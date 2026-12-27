// The credentials file and the lookup (src/credentials.ts), one test per rule. The kit, the same in
// every repository whose API needs credentials: it goes by the first of the repository's
// credentials. Everything is in a scratch directory; no user's file is read, and the only helpers
// run are the fake ones written here.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  CredentialsError,
  CredentialStore,
  credentialProblem,
  credentialValue,
  helperProblem,
  LOCK_STALE_MS,
  LOCK_WAIT_MS,
  maskCredential,
  MAX_SECRET_FILE_BYTES,
  resolveCredentials,
  resolveCredentialsPath,
  runHelper,
  type CredentialLookup,
} from "../src/credentials.js";
import { ClientError, CONFIG_DIR_NAME, CREDENTIALS, PROGRAM, UsageError } from "../src/credentials-spec.js";

const { name: NAME, env: ENV, flag: FLAG, kind: KIND } = CREDENTIALS[0]!;
const SECRET = "Kit0Tst.0123456789abcdefghijklmnopqrstu";
const OTHER = "Oth3rTs.zyxwvutsrqponmlkjihgfedcba98765";
/** A test that starts a process (a helper through /bin/sh) needs more than the 5 s of a fast one. */
const STARTS_A_PROCESS = { timeout: 30_000 };
const POSIX = process.platform !== "win32";
const posix = { skip: !POSIX };

/** Run `fn` with a scratch directory, removed afterwards. */
async function scratch(fn: (dir: string) => unknown): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "credentials-test-"));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A store in `dir` with `content` as its file, edited by hand. */
function handEdited(dir: string, content: unknown): CredentialStore {
  const store = new CredentialStore(join(dir, "app", "credentials"));
  mkdirSync(join(dir, "app"), { mode: 0o700, recursive: true });
  writeFileSync(store.path, typeof content === "string" ? content : JSON.stringify(content), { mode: 0o600 });
  return store;
}

/** The error `fn` throws; it is a `type` and holds none of the test's secrets. */
function errorOf(fn: () => unknown, type: new (...args: never[]) => Error = CredentialsError): string {
  try {
    fn();
  } catch (err) {
    return checked(err, type);
  }
  return assert.fail("nothing was thrown");
}

async function rejectionOf(promise: Promise<unknown>, type: new (...args: never[]) => Error = CredentialsError): Promise<string> {
  try {
    await promise;
  } catch (err) {
    return checked(err, type);
  }
  return assert.fail("nothing was thrown");
}

function checked(err: unknown, type: new (...args: never[]) => Error): string {
  assert.ok(err instanceof type, `${(err as Error).stack}`);
  assert.ok(err instanceof ClientError);
  if (type === UsageError) assert.ok(!(err instanceof CredentialsError));
  for (let at: unknown = err; at instanceof Error; at = at.cause) {
    for (const secret of [SECRET, OTHER]) assert.ok(!at.message.includes(secret), `a message shows the secret: ${at.message}`);
  }
  return err.message;
}

/** `resolveCredentials` with what is given, and every value `onSecret` was told. */
function look(lookup: Partial<CredentialLookup>): { found: ReturnType<typeof resolveCredentials>; secrets: string[] } {
  const secrets: string[] = [];
  return { secrets, found: resolveCredentials({ env: {}, onSecret: (value) => secrets.push(value), helper: { stderr: "ignore" }, ...lookup }) };
}

test("the file is $XDG_CONFIG_HOME/<directory>/credentials, else below ~/.config", () => {
  assert.equal(resolveCredentialsPath({ XDG_CONFIG_HOME: "/xdg", HOME: "/home/u" }), join("/xdg", CONFIG_DIR_NAME, "credentials"));
  for (const env of [{ HOME: "/home/u" }, { HOME: "/home/u", XDG_CONFIG_HOME: "relative/dir" }, { HOME: "/home/u", XDG_CONFIG_HOME: "" }]) {
    assert.equal(resolveCredentialsPath(env), join("/home/u", ".config", CONFIG_DIR_NAME, "credentials"));
  }
  assert.equal(resolveCredentialsPath({ HOME: " " }), join(homedir(), ".config", CONFIG_DIR_NAME, "credentials"));
  assert.equal(CredentialStore.fromEnv({ XDG_CONFIG_HOME: "/xdg" }).path, join("/xdg", CONFIG_DIR_NAME, "credentials"));
});

test("set keeps the value in a file of mode 0600 in a directory of mode 0700, and unset removes it", () =>
  scratch((dir) => {
    const store = new CredentialStore(join(dir, "app", "credentials"));
    assert.equal(store.stored(NAME), undefined);
    store.set(NAME, SECRET);
    assert.deepEqual(store.stored(NAME), { value: SECRET });
    if (POSIX) {
      assert.equal(statSync(store.path).mode & 0o777, 0o600);
      assert.equal(statSync(join(dir, "app")).mode & 0o777, 0o700);
    }
    assert.deepEqual(readdirSync(join(dir, "app")), ["credentials"], "no lock and no temporary file is left");
    store.set("another-name", OTHER);
    assert.deepEqual(store.names(), [NAME, "another-name"].sort());
    assert.equal(store.unset(NAME), true);
    assert.equal(store.unset(NAME), false);
    assert.deepEqual(store.names(), ["another-name"]);
    assert.equal(store.unset("another-name"), true);
    assert.equal(existsSync(store.path), false, "the file goes when nothing is left in it");
  }));

test("unset of what is not stored creates no directory", () =>
  scratch((dir) => {
    assert.equal(new CredentialStore(join(dir, "app", "credentials")).unset(NAME), false);
    assert.deepEqual(readdirSync(dir), []);
  }));

test("a directory others can read is tightened to 0700 when a value is stored", posix, () =>
  scratch((dir) => {
    mkdirSync(join(dir, "app"));
    chmodSync(join(dir, "app"), 0o755);
    new CredentialStore(join(dir, "app", "credentials")).set(NAME, SECRET);
    assert.equal(statSync(join(dir, "app")).mode & 0o777, 0o700);
  }));

test("a value that cannot be used is refused, and nothing is stored", () =>
  scratch((dir) => {
    const store = new CredentialStore(join(dir, "app", "credentials"));
    for (const bad of ["", "  ", `${SECRET}\n${OTHER}`, `${SECRET}\u001b[31m`, `${SECRET}\u0085`]) {
      assert.match(errorOf(() => store.set(NAME, bad), UsageError), /Nothing was stored\.$/);
    }
    assert.match(errorOf(() => store.set("Not A Name", SECRET), UsageError), /^Not a credential name/);
    assert.deepEqual(readdirSync(dir), []);
  }));

test("a key is trimmed and holds no whitespace; a login is used exactly as given", () => {
  const padded = `  ${SECRET} `;
  assert.equal(credentialValue(NAME, padded), KIND === "key" ? SECRET : padded);
  assert.equal(credentialProblem(NAME, SECRET), undefined);
  if (KIND === "key") assert.match(credentialProblem(NAME, "two words") ?? "", /one token/);
  // The API's own rule for the value counts as well.
  assert.notEqual(credentialProblem(NAME, `${SECRET}\u20ac`), undefined, "no header carries a character above U+00FF");
});

test("the file is refused when it is a link (dangling too), not a file, another user's or readable by others", posix, () =>
  scratch((dir) => {
    const store = handEdited(dir, { [NAME]: SECRET });
    for (const mode of [0o640, 0o604, 0o620]) {
      chmodSync(store.path, mode);
      assert.ok(errorOf(() => store.stored(NAME)).endsWith(`chmod 600 ${store.path}`));
    }
    chmodSync(store.path, 0o600);
    assert.deepEqual(store.stored(NAME), { value: SECRET });

    const { getuid } = process;
    process.getuid = () => getuid!() + 1;
    try {
      assert.match(errorOf(() => store.stored(NAME)), /belongs to another user/);
    } finally {
      process.getuid = getuid!;
    }

    const linked = new CredentialStore(join(dir, "linked"));
    for (const target of [store.path, join(dir, "nowhere")]) {
      rmSync(linked.path, { force: true });
      symlinkSync(target, linked.path);
      assert.match(errorOf(() => linked.stored(NAME)), /is a symbolic link;.*replace the link/);
      assert.match(errorOf(() => linked.set(NAME, OTHER)), /is a symbolic link/);
      assert.ok(lstatSync(linked.path).isSymbolicLink());
    }
    assert.match(errorOf(() => new CredentialStore(join(dir, "app")).stored(NAME)), /is not a regular file/);
  }));

test("a value is not stored below a linked directory, whose target's mode would change", posix, () =>
  scratch((dir) => {
    mkdirSync(join(dir, "dotfiles"));
    chmodSync(join(dir, "dotfiles"), 0o755);
    symlinkSync(join(dir, "dotfiles"), join(dir, "app"));
    assert.match(errorOf(() => new CredentialStore(join(dir, "app", "credentials")).set(NAME, SECRET)), /is a symbolic link; .*real directory/);
    assert.equal(statSync(join(dir, "dotfiles")).mode & 0o777, 0o755);
  }));

test("a file that is not a JSON object of names and values is refused, without quoting it", () =>
  scratch((dir) => {
    // The parser's own message quotes the text around the error.
    assert.match(errorOf(() => handEdited(dir, `{ "${NAME}": ${SECRET} }`).stored(NAME)), /is not valid JSON/);
    for (const content of ["[]", "null", '"text"', { [NAME]: 5 }, { [NAME]: { helper: 5 } }, { [NAME]: { helper: "x", value: SECRET } }, { [NAME]: null }]) {
      assert.match(errorOf(() => handEdited(dir, content).stored(NAME)), /is not an object of names and strings/);
    }
  }));

test("a value or name edited by hand is checked like one from config set, and the error names the fix", () =>
  scratch((dir) => {
    for (const bad of ["", " ", `${SECRET}\u001b[31m`, { helper: " " }]) {
      const message = errorOf(() => handEdited(dir, { [NAME]: bad }).stored(NAME));
      assert.ok(message.endsWith(`${PROGRAM} config set ${NAME} replaces it.`), message);
    }
    if (KIND === "key") assert.deepEqual(handEdited(dir, { [NAME]: ` ${SECRET} ` }).stored(NAME), { value: SECRET });
    const message = errorOf(() => handEdited(dir, { [NAME]: SECRET, "x\u001b[31m": SECRET }).names());
    assert.match(message, /holds "x\\u001b\[31m", which is not a credential name/);
    assert.equal(handEdited(dir, {}).stored("constructor"), undefined, "a name of Object.prototype is not stored");
  }));

test("the file is replaced, never rewritten: a reader of the old one has all of it", posix, () =>
  scratch((dir) => {
    const store = handEdited(dir, { [NAME]: SECRET });
    const before = readFileSync(store.path, "utf8");
    // Left by a run of this pid that crashed before the rename.
    writeFileSync(`${store.path}.tmp-${process.pid}`, "half", { mode: 0o644 });
    const fd = openSync(store.path, "r");
    try {
      store.set(NAME, OTHER);
      assert.equal(readFileSync(fd, "utf8"), before);
    } finally {
      closeSync(fd);
    }
    assert.deepEqual(store.stored(NAME), { value: OTHER });
    assert.equal(statSync(store.path).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(join(dir, "app")), ["credentials"]);
  }));

test("a write that fails names the file and leaves the old one", { skip: !POSIX || process.getuid?.() === 0 }, () =>
  scratch((dir) => {
    const store = handEdited(dir, { [NAME]: SECRET });
    chmodSync(join(dir, "app"), 0o500);
    try {
      for (const write of [() => store.set(NAME, OTHER), () => store.unset(NAME)]) {
        assert.ok(errorOf(write).startsWith(`Could not write the credentials file ${store.path}: EACCES`));
      }
    } finally {
      chmodSync(join(dir, "app"), 0o700);
    }
    assert.deepEqual(store.stored(NAME), { value: SECRET });
  }));

test("a write waits for another writer's lock, gives up after the wait, and takes over one left by a crash", () =>
  scratch((dir) => {
    let now = Date.now();
    const slept: number[] = [];
    let onSleep = (): void => {};
    const sleep = (ms: number): void => {
      slept.push(ms);
      now += ms;
      onSleep();
    };
    const store = new CredentialStore(join(dir, "app", "credentials"), { now: () => now, sleep });
    store.set(NAME, SECRET);
    const lock = `${store.path}.lock`;
    writeFileSync(lock, "1\n");
    utimesSync(lock, now / 1000, now / 1000);
    assert.match(errorOf(() => store.set(NAME, OTHER)), /^Another .* config is writing .*; try again\.$/);
    assert.ok(slept.reduce((a, b) => a + b, 0) >= LOCK_WAIT_MS);
    assert.deepEqual(store.stored(NAME), { value: SECRET });
    assert.ok(existsSync(lock), "another writer's lock is left alone");
    // Released while waiting: the write goes on.
    onSleep = () => rmSync(lock, { force: true });
    store.set(NAME, OTHER);
    assert.deepEqual(store.stored(NAME), { value: OTHER });
    onSleep = () => {};
    writeFileSync(lock, "1\n");
    utimesSync(lock, now / 1000, now / 1000);
    now += LOCK_STALE_MS + 1000;
    slept.length = 0;
    assert.equal(store.unset(NAME), true);
    assert.deepEqual(slept, []);
    assert.equal(existsSync(lock), false);
  }));

test("a mask shows the ends of a long value only, and nothing of a password", () => {
  assert.equal(maskCredential("abcd0123456789efwxyz", "api-key"), "abcd…wxyz");
  assert.equal(maskCredential("abcd0123456789efxyz", "api-key"), "****");
  assert.equal(maskCredential("abcd0123456789efwxyz", "password"), "****");
});

test("a flag wins over the variable, the variable over its _FILE's place, then systemd, then the file", () =>
  scratch(async (dir) => {
    const secretFile = join(dir, "secret");
    writeFileSync(secretFile, "from-env-file-0123456789\n");
    mkdirSync(join(dir, "systemd"));
    writeFileSync(join(dir, "systemd", NAME), "from-systemd-0123456789");
    const store = handEdited(dir, { [NAME]: "from-file-0123456789" });
    const flags = { [NAME]: { value: "from-flag-0123456789", flag: FLAG } };
    const CREDENTIALS_DIRECTORY = join(dir, "systemd");
    const only = { choose: () => [NAME] };
    for (const [lookup, value, origin, kind, where] of [
      [{ env: { [ENV]: "from-env-0123456789", CREDENTIALS_DIRECTORY }, flags, store }, "from-flag-0123456789", "run", "flag", FLAG],
      [{ env: { [ENV]: "from-env-0123456789", CREDENTIALS_DIRECTORY }, store }, "from-env-0123456789", "run", "env", ENV],
      [{ env: { [`${ENV}_FILE`]: secretFile, [ENV]: " ", CREDENTIALS_DIRECTORY }, store }, "from-env-file-0123456789", "run", "env-file", `${secretFile} (${ENV}_FILE)`],
      [{ env: { CREDENTIALS_DIRECTORY, [ENV]: "" }, store }, "from-systemd-0123456789", "systemd", "systemd", `${join(dir, "systemd", NAME)} ($CREDENTIALS_DIRECTORY)`],
      [{ env: { CREDENTIALS_DIRECTORY: dir }, store }, "from-file-0123456789", "file", "file", store.path],
    ] as const) {
      const { found, secrets } = look({ ...lookup, ...only });
      assert.deepEqual(await found, { origin, values: { [NAME]: value }, places: { [NAME]: { kind, where } } });
      assert.ok(secrets.includes(value));
    }
    assert.equal(await look({}).found, undefined);
    assert.equal(await look({ env: { CREDENTIALS_DIRECTORY: dir }, store: new CredentialStore(join(dir, "none")) }).found, undefined);
  }));

test("the sources after the one that gives a credential are not read", () =>
  scratch(async (dir) => {
    const store = handEdited(dir, "not JSON");
    assert.equal((await look({ env: { [ENV]: SECRET, CREDENTIALS_DIRECTORY: join(dir, "app", "credentials") }, store, choose: () => [NAME] }).found)?.origin, "run");
  }));

test("a variable and its _FILE both set is a usage error naming both", async () => {
  const message = await rejectionOf(look({ env: { [ENV]: SECRET, [`${ENV}_FILE`]: "/nowhere" } }).found, UsageError);
  assert.ok(message.includes(`${ENV} and ${ENV}_FILE are both set`), message);
});

test("a value that cannot be used is an error naming its source, never a reason to try the next", () =>
  scratch(async (dir) => {
    const bad = `${SECRET}\u0007`;
    const store = handEdited(dir, { [NAME]: OTHER });
    writeFileSync(join(dir, "secret"), bad);
    writeFileSync(join(dir, NAME), bad);
    const choose = () => [NAME];
    for (const [lookup, type, source] of [
      [{ flags: { [NAME]: { value: bad, flag: FLAG } } }, UsageError, FLAG],
      [{ env: { [ENV]: bad } }, UsageError, ENV],
      [{ env: { [`${ENV}_FILE`]: join(dir, "secret") } }, CredentialsError, `${ENV}_FILE`],
      [{ env: { CREDENTIALS_DIRECTORY: dir } }, CredentialsError, "$CREDENTIALS_DIRECTORY"],
    ] as const) {
      const { found, secrets } = look({ ...lookup, store, choose });
      const message = await rejectionOf(found, type);
      assert.ok(message.includes(source) && message.includes("cannot be used"), message);
      assert.ok(secrets.includes(bad), "a secret of the run before it is refused");
    }
  }));

test("a secret file is a regular file of at most 4 KiB in UTF-8, one line break at its end dropped", () =>
  scratch(async (dir) => {
    const path = join(dir, "secret");
    const env = { [`${ENV}_FILE`]: path };
    const read = async (content: string | Buffer): Promise<string | undefined> => {
      writeFileSync(path, content);
      return (await look({ env, choose: () => [NAME] }).found)?.values[NAME];
    };
    for (const end of ["", "\n", "\r\n"]) assert.equal(await read(SECRET + end), SECRET);
    // Only one: a key is trimmed anyway, and a login that holds a line break is refused.
    if (KIND === "key") assert.equal(await read(`${SECRET}\n\n`), SECRET);
    else assert.match(await rejectionOf(read(`${SECRET}\n\n`)), /control character/);
  }));

test("a secret file that is too large, not text, missing, a directory or a FIFO is refused at once", posix, () =>
  scratch(async (dir) => {
    const path = join(dir, "secret");
    const env = { [`${ENV}_FILE`]: path };
    const refused = (): Promise<string> => rejectionOf(look({ env, choose: () => [NAME] }).found);
    assert.match(await refused(), /does not exist/);
    writeFileSync(path, "a".repeat(MAX_SECRET_FILE_BYTES + 1));
    assert.match(await refused(), /larger than 4096 bytes/);
    writeFileSync(path, Buffer.from([0x61, 0xff, 0x62]));
    assert.match(await refused(), /not valid UTF-8/);
    rmSync(path);
    mkdirSync(path);
    assert.match(await refused(), /not a regular file/);
    rmSync(path, { recursive: true });
    execFileSync("mkfifo", [path]);
    assert.match(await refused(), /not a regular file/);
    rmSync(path);
    // Kubernetes mounts a secret as a link, owned by root and readable by others.
    writeFileSync(join(dir, "..data"), SECRET, { mode: 0o644 });
    symlinkSync(join(dir, "..data"), path);
    assert.equal((await look({ env, choose: () => [NAME] }).found)?.values[NAME], SECRET);
  }));

test("a helper is stored instead of the value, and run when the credential is needed", { ...STARTS_A_PROCESS, ...posix }, () =>
  scratch(async (dir) => {
    const store = new CredentialStore(join(dir, "app", "credentials"));
    const ran = join(dir, "ran");
    const helper = `echo x >> '${ran}'; echo ${SECRET}; echo notes`;
    store.setHelper(NAME, helper);
    assert.deepEqual(store.stored(NAME), { helper });
    assert.equal(existsSync(ran), false, "storing and showing it runs nothing");
    // What the choice leaves out is not run.
    assert.deepEqual((await look({ store, choose: () => [] }).found)?.values, {});
    assert.equal(existsSync(ran), false);
    const { found, secrets } = look({ store, choose: () => [NAME] });
    assert.deepEqual(await found, { origin: "file", values: { [NAME]: SECRET }, places: { [NAME]: { kind: "helper", where: store.path } } });
    assert.deepEqual([...new Set(secrets)], [SECRET]);
    assert.equal(readFileSync(ran, "utf8"), "x\n");
    store.setHelper(NAME, "printf 'a\\001b'");
    assert.match(await rejectionOf(look({ store, choose: () => [NAME] }).found), /^The credential helper `printf .*` \(.*\) gave a .* that cannot be used/);
    for (const bad of [" ", "echo a\necho b"]) assert.match(errorOf(() => store.setHelper(NAME, bad), UsageError), /Nothing was stored\.$/);
  }));

test("a helper is refused on Windows, which has no /bin/sh", () => {
  assert.match(helperProblem("op read x", "win32") ?? "", /Windows/);
  assert.equal(helperProblem("op read x", "linux"), undefined);
});

test("a helper's first line is the value: no stdin, the rest read and dropped, its stderr kept out", { ...STARTS_A_PROCESS, ...posix }, async () => {
  const run = (command: string): Promise<string> => runHelper(command, { stderr: "ignore" });
  assert.equal(await run(`printf '${SECRET}\\r\\nnotes\\n'`), SECRET);
  assert.equal(await run(`printf ' ${SECRET} '`), ` ${SECRET} `, "nothing but the line break is dropped");
  assert.equal(await run(`cat; echo ${SECRET}`), SECRET, "stdin is empty, not the terminal");
  // More than a pipe holds: a helper that could not write it would fail or wait forever.
  assert.equal(await run(`echo ${SECRET}; head -c 1000000 /dev/zero && exit 0`), SECRET);
  // A process it leaves behind keeps stdout open; the answer does not wait for it.
  const start = Date.now();
  assert.equal(await run(`sleep 8 & echo ${SECRET}`), SECRET);
  assert.ok(Date.now() - start < 6_000);
});

test("a helper that fails, prints nothing or too much, or takes too long is an error naming it, never its output", { ...STARTS_A_PROCESS, ...posix }, async () => {
  for (const [command, reason] of [
    [`echo 'Kit0Tst'.0123456789abcdefghijklmnopqrstu; exit 3`, /failed \(exit 3\)\.$/],
    ["exit 0", /printed nothing on its first line\.$/],
    [`printf '\\nKit0Tst'.0123456789abcdefghijklmnopqrstu`, /printed nothing on its first line\.$/],
    ["head -c 5000 /dev/zero | tr '\\0' a", /printed a line longer than 4096 bytes\.$/],
    ["printf 'a\\377b'", /not valid UTF-8/],
    ["kill -9 $$", /was ended by SIGKILL\.$/],
  ] as const) {
    const message = await rejectionOf(runHelper(command, { stderr: "ignore" }));
    assert.match(message, reason);
    assert.ok(message.includes(`\`${command}\``), message);
  }
  await scratch(async (dir) => {
    const late = join(dir, "late");
    assert.match(await rejectionOf(runHelper(`sleep 0.4; touch '${late}'`, { stderr: "ignore", timeoutMs: 100 })), /did not finish within 0\.1 s\.$/);
    await new Promise((resolve) => setTimeout(resolve, 800));
    assert.equal(existsSync(late), false, "it is ended, not left running");
  });
});
