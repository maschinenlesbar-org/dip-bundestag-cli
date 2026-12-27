// Conformance test P33: the credentials through the CLI. The rules of the store and the lookup are
// tested with the client (packages/client/test/credentials.test.ts); here is what a user meets:
// - what a run sends: the command line > the variable or its _FILE > $CREDENTIALS_DIRECTORY >
//   the credentials file, and nothing pieced together from two of them;
// - `config`: a value never from argv and never repeated, stored in a 0600 file, shown masked
//   unless --reveal; a helper's command shown, and run only for a request or --reveal;
// - a refused file (a link, one others can read) stops the run that needs it, and only that;
// - a value from any source is replaced in every record; none is in --help;
// - a failure is a record of `<program>.config`.
// Every file is in a scratch directory and every helper a fake one: no user's file is read, and no
// keychain is ever asked. Shared across the repos whose API needs credentials; only the adapter
// differs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { CliDeps } from "../src/cli/io.js";
import { ClientError, CredentialStore, CREDENTIALS, PROGRAM, readSecretFrom, storeCredential } from "../src/cli/credentials.js";
import { run } from "../src/cli/run.js";
import { defaultDeps } from "../src/cli/program.js";
import { makeMockTransport } from "@maschinenlesbar.org/dip-bundestag-client/test/helpers";
import type { HttpRequest, HttpResponse } from "@maschinenlesbar.org/dip-bundestag-client/internal/http";

// ---- adapter (per repo) -------------------------------------------------------------
import { jsonResponse } from "./helpers.js";
import { DipClient as Client } from "@maschinenlesbar.org/dip-bundestag-client/internal/client";
/** A command that makes one request and sends the credentials. */
const COMMAND = ["vorgang", "list"];
/** Its answer. */
const answer = (): HttpResponse => jsonResponse({ numFound: 0, documents: [] });
/** The credentials of one whole login (or the key), by name, with values the API's rules accept. */
const LOGIN: Record<string, string> = { "api-key": "P33Key1.0123456789abcdefghijklmnopqrstu" };
/** True when `request` carries `login`, and nothing else, as its credentials; an empty one: none. */
const sends = (request: HttpRequest, login: Record<string, string>): boolean => request.headers?.["Authorization"] === (login["api-key"] === undefined ? undefined : `ApiKey ${login["api-key"]}`);
/** Another value for the credentials. */
const other = (n: number): Record<string, string> => ({ "api-key": `P33Oth${n}.zyxwvutsrqponmlkjihgfedcba98765` });
/** Whether `--base-url` takes a user name and password in the URL; some CLIs refuse one that has them. */
const BASE_URL_USERINFO: boolean = true;
// --------------------------------------------------------------------------------------

const NAMES = Object.keys(LOGIN);
/** The credential of LOGIN that is a secret whatever the API: the last one (a key, a password). */
const SECRET_NAME = NAMES[NAMES.length - 1]!;
const SECRET = LOGIN[SECRET_NAME]!;
const spec = (name: string): (typeof CREDENTIALS)[number] => CREDENTIALS.find((c) => c.name === name)!;
/** A test that starts a process (a helper through /bin/sh) needs more than the 5 s of a fast one. */
const STARTS_A_PROCESS = { timeout: 30_000 };
const posix = { skip: process.platform === "win32" };

interface Cli {
  dir: string;
  store: CredentialStore;
  requests: HttpRequest[];
  /** Run `argv` with `env`; `stdin` is what `config set` reads. */
  run(argv: string[], options?: { env?: Record<string, string>; stdin?: string }): Promise<{ code: number; out: string; err: string }>;
}

/** A CLI with its credentials file in a scratch directory; every run's output is checked for secrets unless `reveals`. */
async function withCli(fn: (cli: Cli) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "p33-"));
  const store = new CredentialStore(join(dir, "app", "credentials"));
  const mock = makeMockTransport(answer);
  try {
    await fn({
      dir,
      store,
      requests: mock.calls,
      async run(argv, { env = {}, stdin } = {}) {
        const out: string[] = [];
        const err: string[] = [];
        const deps: CliDeps = {
          ...defaultDeps,
          io: {
            ...defaultDeps.io,
            out: (text) => out.push(text),
            outRaw: (text) => out.push(text),
            err: (text) => err.push(text),
            readSecret: () => (stdin === undefined ? assert.fail("stdin was read") : readSecretFrom(Readable.from([Buffer.from(stdin)]), { write: () => true }, "")),
          },
          env,
          createClient: (options) => new Client({ ...options, transport: mock.transport }),
          credentials: () => store,
        };
        const code = await run(argv, deps);
        return { code, out: out.join("\n"), err: err.join("\n") };
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** `login` as environment variables; with `suffix` "_FILE", as files in `dir`. */
function envOf(login: Record<string, string>, dir?: string): Record<string, string> {
  return Object.fromEntries(
    Object.entries(login).map(([name, value]) => {
      if (dir === undefined) return [spec(name).env, value];
      writeFileSync(join(dir, `env-${name}`), `${value}\n`);
      return [`${spec(name).env}_FILE`, join(dir, `env-${name}`)];
    }),
  );
}

function storeAll(store: CredentialStore, login: Record<string, string>): void {
  for (const [name, value] of Object.entries(login)) store.set(name, value);
}

function assertNoSecret(text: string, login: Record<string, string> = LOGIN): void {
  const secret = login[SECRET_NAME]!;
  for (const form of [secret, encodeURIComponent(secret)]) assert.ok(!text.includes(form), `the ${SECRET_NAME} is shown:\n${text}`);
}

test("P33: a run sends the environment's credentials, else systemd's, else the stored ones, else none", () =>
  withCli(async (cli) => {
    const sent = async (login: Record<string, string>, env: Record<string, string>): Promise<void> => {
      const result = await cli.run(COMMAND, { env });
      assert.equal(result.code, 0, result.err);
      assert.ok(sends(cli.requests.at(-1)!, login), JSON.stringify(cli.requests.at(-1)!.headers));
      assert.equal(result.err, "");
    };
    storeAll(cli.store, LOGIN);
    await sent(LOGIN, {});
    const systemd = join(cli.dir, "systemd");
    mkdirSync(systemd);
    for (const [name, value] of Object.entries(other(1))) writeFileSync(join(systemd, name), value);
    await sent(other(1), { CREDENTIALS_DIRECTORY: systemd });
    await sent(other(2), { CREDENTIALS_DIRECTORY: systemd, ...envOf(other(2)) });
    await sent(other(3), { CREDENTIALS_DIRECTORY: systemd, ...envOf(other(3), cli.dir) });
  }));

test("P33: a login is never pieced together from two sources", { skip: NAMES.length < 2 }, () =>
  withCli(async (cli) => {
    storeAll(cli.store, LOGIN);
    const half = { [spec(NAMES[0]!).env]: other(1)[NAMES[0]!]! };
    const result = await cli.run(COMMAND, { env: half });
    assert.equal(result.code, 2, result.err);
    assert.deepEqual(cli.requests, []);
    assertNoSecret(result.err);
  }));

test("P33: a variable and its _FILE both set is a usage error naming both", () =>
  withCli(async (cli) => {
    const { env } = spec(SECRET_NAME);
    const result = await cli.run(COMMAND, { env: { ...envOf(LOGIN), [`${env}_FILE`]: "/nowhere" } });
    assert.equal(result.code, 2);
    assert.ok(result.err.includes(`ERROR [${PROGRAM}.cli] ${env} and ${env}_FILE are both set`), result.err);
    assert.deepEqual(cli.requests, []);
  }));

test("P33: config set stores a piped value in a 0600 file; get and list show it masked, get --reveal whole", posix, () =>
  withCli(async (cli) => {
    const set = await cli.run(["config", "set", SECRET_NAME], { stdin: `${SECRET}\n` });
    assert.equal(set.code, 0, set.err);
    assert.match(set.err, new RegExp(`INFO  \\[${PROGRAM}\\.config\\] Stored ${SECRET_NAME} `));
    assertNoSecret(set.err + set.out);
    assert.deepEqual(cli.store.stored(SECRET_NAME), { value: SECRET });
    assert.equal(statSync(cli.store.path).mode & 0o777, 0o600);
    for (const argv of [["config", "get", SECRET_NAME], ["config", "list"]]) {
      const shown = await cli.run(argv);
      assert.equal(shown.code, 0, shown.err);
      assertNoSecret(shown.out + shown.err);
      assert.match(shown.out, /….{4}$|\*\*\*\*$/);
    }
    cli.store.set(SECRET_NAME, `p33:${SECRET}`);
    // Whole, even when stdout would replace the same text as the base URL's credentials.
    const baseUrl = BASE_URL_USERINFO ? ["--base-url", `https://p33:${encodeURIComponent(SECRET)}@mirror.example`] : [];
    const revealed = await cli.run([...baseUrl, "config", "get", SECRET_NAME, "--reveal"], { env: envOf(LOGIN) });
    assert.deepEqual([revealed.code, revealed.out], [0, `p33:${SECRET}`]);
    assert.equal((await cli.run(["config", "unset", SECRET_NAME])).code, 0);
    assert.equal(existsSync(cli.store.path), false);
    for (const argv of [["config", "unset", SECRET_NAME], ["config", "get", SECRET_NAME]]) {
      const missing = await cli.run(argv);
      assert.equal(missing.code, 1);
      assert.match(missing.err, new RegExp(`ERROR \\[${PROGRAM}\\.config\\] No ${SECRET_NAME} is stored in `));
    }
  }));

test("P33: a secret typed into any config command is refused and never repeated, and stdin is not read", () =>
  withCli(async (cli) => {
    const { flag } = spec(SECRET_NAME);
    for (const argv of [
      ["set", SECRET_NAME, SECRET],
      ["set", SECRET],
      ["set", SECRET_NAME, `--value=${SECRET}`],
      ["set", SECRET_NAME, "--value", SECRET],
      ["set", SECRET_NAME, flag, SECRET],
      ["set", SECRET_NAME, `${flag}=${SECRET}`],
      ["get", SECRET],
      ["get", SECRET_NAME, SECRET],
      ["get", SECRET_NAME, `--x=${SECRET}`],
      ["unset", SECRET],
      ["unset", SECRET_NAME, SECRET],
      ["list", SECRET],
      ["list", `--x=${SECRET}`],
    ]) {
      const result = await cli.run(["config", ...argv]);
      assert.equal(result.code, 2, `${argv.join(" ")}\n${result.err}`);
      assertNoSecret(result.err + result.out);
      if (argv[1] === SECRET_NAME && argv[0] === "set") assert.match(result.err, /shell history/, argv.join(" "));
    }
    assert.equal(existsSync(cli.store.path), false);
  }));

test("P33: config set refuses a value that cannot be used, and config refuses -o", () =>
  withCli(async (cli) => {
    for (const stdin of ["", " \n", `${SECRET}\n${SECRET}\n`, "x".repeat(70_000)]) {
      const result = await cli.run(["config", "set", SECRET_NAME], { stdin });
      assert.equal(result.code, 2, result.err);
      assert.match(result.err, /[Nn]othing was stored/);
      assertNoSecret(result.err);
    }
    // An endless input is refused, not collected.
    let sent = 0;
    const endless = Readable.from((function* () { for (;; sent++) yield Buffer.alloc(16_384, "a"); })());
    await assert.rejects(readSecretFrom(endless, { write: () => true }, ""), /longer than 64 KiB/);
    assert.ok(sent < 50);
    storeAll(cli.store, LOGIN);
    const target = join(cli.dir, "out.txt");
    const result = await cli.run(["config", "get", SECRET_NAME, "--reveal", "-o", target]);
    assert.deepEqual([result.code, result.out, existsSync(target)], [2, "", false], result.err);
  }));

test("P33: a file others can read, or a link, stops the run that needs it, and only that", posix, () =>
  withCli(async (cli) => {
    storeAll(cli.store, LOGIN);
    chmodSync(cli.store.path, 0o644);
    const readable = await cli.run(COMMAND);
    assert.equal(readable.code, 1);
    assert.ok(readable.err.includes(`ERROR [${PROGRAM}.config]`) && readable.err.includes(`chmod 600 ${cli.store.path}`), readable.err);
    assert.deepEqual(cli.requests, []);
    chmodSync(cli.store.path, 0o600);
    renameSync(cli.store.path, join(cli.dir, "elsewhere"));
    for (const target of ["elsewhere", "nowhere"]) {
      rmSync(cli.store.path, { force: true });
      symlinkSync(join(cli.dir, target), cli.store.path);
      const linked = await cli.run(COMMAND);
      assert.equal(linked.code, 1);
      assert.match(linked.err, /is a symbolic link/);
    }
    assert.equal((await cli.run(COMMAND, { env: envOf(other(1)) })).code, 0, "credentials given another way don't read it");
  }));

test("P33: a value from any source is a secret of the run: no record shows it, in any spelling", () =>
  withCli(async (cli) => {
    storeAll(cli.store, LOGIN);
    for (const env of [{}, envOf(LOGIN), envOf(LOGIN, cli.dir)]) {
      const err: string[] = [];
      const code = await run(COMMAND, {
        io: { ...defaultDeps.io, out: () => {}, err: (line) => err.push(line) },
        env,
        // An error that holds the value: the log replaces it, whatever the client scrubs itself.
        createClient: () => {
          throw new ClientError(`refused ${SECRET}, ${encodeURIComponent(SECRET)}`);
        },
        credentials: () => cli.store,
      });
      assert.equal(code, 1);
      assert.match(err.join("\n"), /refused \*\*\*, \*\*\*$/);
    }
    // Before any lookup: a failure outside the run's actions knows only the environment and argv.
    const lines: string[] = [];
    await run(["bogus", SECRET], { io: { ...defaultDeps.io, out: () => {}, err: (line) => lines.push(line) }, env: envOf({ [SECRET_NAME]: `bogus` }), createClient: () => assert.fail() });
    assert.match(lines.join("\n"), /unknown command '\*\*\*'/);
    const secrets: string[] = [];
    storeCredential({ io: { ...defaultDeps.io, out: () => {}, err: () => {} }, env: {}, createClient: () => assert.fail(), credentials: () => cli.store, addSecret: (value) => secrets.push(value) }, SECRET_NAME, SECRET);
    assert.deepEqual(secrets, [SECRET]);
  }));

test("P33: a stored value that cannot be used is an ERROR record naming the file and the fix", () =>
  withCli(async (cli) => {
    storeAll(cli.store, LOGIN);
    writeFileSync(cli.store.path, JSON.stringify({ ...LOGIN, [SECRET_NAME]: `${SECRET}\u0007` }), { mode: 0o600 });
    const result = await cli.run(COMMAND);
    assert.equal(result.code, 1);
    assert.ok(result.err.includes(`ERROR [${PROGRAM}.config] The ${SECRET_NAME} stored in ${cli.store.path} cannot be used`), result.err);
    assertNoSecret(result.err);
    assert.deepEqual(cli.requests, []);
  }));

test("P33: no help shows a credential of the environment or the file, or reads the file", () =>
  withCli(async (cli) => {
    storeAll(cli.store, LOGIN);
    chmodSync(cli.store.path, 0o644);
    for (const argv of [["--help"], ["config", "--help"], ["config", "set", "--help"], [...COMMAND, "--help"], ["help", "config"], []]) {
      const help = await cli.run(argv, { env: envOf(LOGIN) });
      if (argv.length > 0) assert.equal(help.code, 0, help.err);
      assertNoSecret(help.out + help.err);
    }
  }));

test("P33: a helper is shown as its command and run for a request and --reveal only", { ...STARTS_A_PROCESS, ...posix }, () =>
  withCli(async (cli) => {
    storeAll(cli.store, LOGIN);
    const ran = join(cli.dir, "ran");
    // The value comes from a file, so the command does not hold it.
    writeFileSync(join(cli.dir, "vault"), `${SECRET}\nnotes\n`);
    const helper = `touch '${ran}'; cat '${join(cli.dir, "vault")}'`;
    const set = await cli.run(["config", "set", SECRET_NAME, "--helper", helper]);
    assert.equal(set.code, 0, set.err);
    assert.equal((await cli.run(["config", "get", SECRET_NAME])).out, `helper: ${helper}`);
    assert.ok((await cli.run(["config", "list"])).out.includes(`${SECRET_NAME}  helper: ${helper}`));
    assert.equal(existsSync(ran), false);
    const revealed = await cli.run(["config", "get", SECRET_NAME, "--reveal"]);
    assert.deepEqual([revealed.code, revealed.out], [0, SECRET]);
    assert.ok(existsSync(ran));
    const result = await cli.run(COMMAND);
    assert.equal(result.code, 0, result.err);
    assert.ok(sends(cli.requests.at(-1)!, LOGIN));
    await cli.run(["config", "set", SECRET_NAME, "--helper", `cat '${join(cli.dir, "vault")}'; exit 7`]);
    const failed = await cli.run(COMMAND);
    assert.equal(failed.code, 1);
    assert.match(failed.err, new RegExp(`ERROR \\[${PROGRAM}\\.config\\] The credential helper .*failed \\(exit 7\\)`));
    assertNoSecret(failed.err);
  }));

test("P33: a run built without a credentials file reads none, and config says so", async () => {
  const requests: HttpRequest[] = [];
  const err: string[] = [];
  const deps: CliDeps = {
    io: { ...defaultDeps.io, out: () => {}, err: (line) => err.push(line) },
    // Were the file looked up from the environment, this one would be refused.
    env: { XDG_CONFIG_HOME: "/dev/null" },
    createClient: (options) => new Client({ ...options, transport: async (request) => (requests.push(request), answer()) }),
  };
  await run(COMMAND, deps);
  assert.ok(requests.every((request) => sends(request, {})));
  assert.equal(await run(["config", "list"], deps), 1);
  assert.match(err.at(-1)!, /without a credentials file/);
});
