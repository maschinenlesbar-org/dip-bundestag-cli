// The API's credentials: where they are kept and how they are found. The kit, the same file in
// every repository whose API needs credentials; what differs (the names, the variables, the rules
// for a value) is credentials-spec.ts.
//
// They are looked for in this order, and the first source that gives any wins:
//
//   1. the run itself: a flag or stdin, else the variable `X`, else the file `X_FILE` names
//      (Docker's and Kubernetes' secrets); per credential, so `--username` goes with a password
//      from the environment
//   2. a file named like the credential in $CREDENTIALS_DIRECTORY (systemd's LoadCredential=)
//   3. the credentials file `<program> config` writes:
//      $XDG_CONFIG_HOME/<directory>/credentials   (else ~/.config/<directory>/credentials)
//
// A login is never pieced together from two of these.
//
// The credentials file is one JSON object of name -> value, mode 0600 in a directory of mode 0700,
// replaced atomically. A value is the credential itself, or `{ "helper": "<command>" }`: a command
// that prints it (`op read …`, `pass show …`), run when the credential is needed. A helper runs only
// because its user stored it: nothing here ever asks a keychain or a password manager by itself.
//
// It lives with the client (an internal module, not part of the library's public surface) because
// both apps read it: the CLI and the MCP server. Only the CLI writes it.

import { spawn } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { ClientError, CONFIG_DIR_NAME, CREDENTIALS, PROGRAM, UsageError } from "./credentials-spec.js";

/** One credential of the API (credentials-spec.ts lists them). */
export interface CredentialSpec {
  /** Its name in the credentials file, in `config set <name>` and in $CREDENTIALS_DIRECTORY. */
  readonly name: string;
  /** Its environment variable; `<env>_FILE` names a file that holds it. */
  readonly env: string;
  /** Its command-line flag. */
  readonly flag: string;
  /**
   * Whether the flag takes the value itself: `value` (a user name, a key the API's provider
   * publishes), `deprecated` (still, with a warning) or `refused` (a secret: argv is visible in `ps`).
   */
  readonly argv: "value" | "deprecated" | "refused";
  /**
   * `key`: one token, so spaces around it are dropped and spaces inside refused. `login`: used
   * exactly as given (a password may hold spaces), only control characters are refused.
   */
  readonly kind: "key" | "login";
  /** Why the API's client could not send `value`, or undefined. */
  readonly problem: (value: string) => string | undefined;
}

/** The environment a lookup reads (injected: a test never reads the real one). */
type Env = Readonly<Record<string, string | undefined>>;

/**
 * A problem with where a credential is kept: the credentials file (reading, writing, its lock), a
 * secret file, a helper, or a value in one of them that cannot be used. Exit 1, logged as an ERROR
 * of `<program>.config`. A usage error (a flag, a variable) is the client's own usage error.
 */
export class CredentialsError extends ClientError {}

/** The most bytes a secret file or a helper's line may hold. */
export const MAX_SECRET_FILE_BYTES = 4096;

const NAME = /^[a-z0-9][a-z0-9-]*$/;

/** The rules for `name`; an unknown name (a file edited by hand) goes by the first credential's kind. */
function specOf(name: string): Pick<CredentialSpec, "kind" | "problem"> {
  return CREDENTIALS.find((spec) => spec.name === name) ?? { kind: CREDENTIALS[0]!.kind, problem: () => undefined };
}

/** `raw` as the credential `name` is used: a key trimmed, a login exactly as given. */
export function credentialValue(name: string, raw: string): string {
  return specOf(name).kind === "key" ? raw.trim() : raw;
}

/** True when `text` holds a control character other than a tab (a line break included). */
function hasControlCharacter(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if ((c < 0x20 && c !== 0x09) || (c >= 0x7f && c <= 0x9f)) return true;
  }
  return false;
}

/**
 * Why `value` cannot be used as the credential `name`, or undefined. `config set` refuses such a
 * value, and one from any other source is checked the same way before it is sent. Never repeats it.
 */
export function credentialProblem(name: string, value: string): string | undefined {
  const spec = specOf(name);
  if (value.trim() === "") return "The value is empty.";
  if (spec.kind === "key" && (/\s/.test(value) || hasControlCharacter(value))) {
    return "The value holds whitespace or control characters; a key is one token.";
  }
  if (hasControlCharacter(value)) return "The value holds a control character (a line break, perhaps).";
  return spec.problem(value);
}

/**
 * Why `command` cannot be stored as a helper, or undefined. It runs through /bin/sh, so there is
 * none on Windows.
 */
export function helperProblem(command: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform === "win32") return "A helper runs through /bin/sh, which Windows does not have; store the value itself instead.";
  if (command.trim() === "") return "The helper command is empty.";
  if (hasControlCharacter(command)) return "The helper command holds a control character (a line break, perhaps).";
  return undefined;
}

/** Where the credentials file is; `HOME` from `env` first, only then the system's home directory. */
export function resolveCredentialsPath(env: Env): string {
  const xdg = env["XDG_CONFIG_HOME"];
  if (xdg !== undefined && isAbsolute(xdg)) return join(xdg, CONFIG_DIR_NAME, "credentials");
  const home = env["HOME"] !== undefined && env["HOME"].trim() !== "" ? env["HOME"] : homedir();
  return join(home, ".config", CONFIG_DIR_NAME, "credentials");
}

/** Below this length a value shows nothing of itself: eight of twelve characters is most of it. */
const MASK_MIN_LENGTH = 20;

/**
 * `abcd…wxyz`: enough to tell two values apart, never enough to use one. A value shorter than 20
 * characters, and a password whatever its length, shows nothing, not even its length: `****`.
 */
export function maskCredential(value: string, name: string): string {
  return !/(^|-)password$/.test(name) && value.length >= MASK_MIN_LENGTH ? `${value.slice(0, 4)}…${value.slice(-4)}` : "****";
}

/** How long a write waits for another writer's lock before giving up (ms). */
export const LOCK_WAIT_MS = 2_000;
/** A lock older than this (ms) is left over from a crash and taken over. */
export const LOCK_STALE_MS = 30_000;
/** The wait between two attempts at the lock (ms). */
const LOCK_RETRY_MS = 50;

/** The clock and the (synchronous) wait of the lock, injectable for tests. */
export interface CredentialStoreOptions {
  /** Milliseconds since the epoch. Unset, `Date.now`. */
  now?: (() => number) | undefined;
  /** Block for `ms` milliseconds. Unset, a real wait. */
  sleep?: ((ms: number) => void) | undefined;
}

/** A synchronous wait: a write stays synchronous, and the wait is short. */
function blockFor(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** What the file holds under a name: the credential itself, or the command that prints it. */
export type StoredCredential = { value: string; helper?: undefined } | { helper: string; value?: undefined };

/** The file's JSON: name -> value, or name -> `{ helper }`. */
type FileContent = Record<string, string | { helper: string }>;

function reasonOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function codeOf(err: unknown): unknown {
  return (err as { code?: unknown } | undefined)?.code;
}

/**
 * The credentials file. Reading it checks what ssh checks of a private key: a regular file, owned
 * by this user, readable by nobody else. Anything else is a `CredentialsError` naming the fix,
 * rather than a secret quietly used from a file others can read (or a helper others could write).
 */
export class CredentialStore {
  readonly path: string;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => void;

  constructor(path: string, options: CredentialStoreOptions = {}) {
    this.path = resolve(path);
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? blockFor;
  }

  /** The store at `resolveCredentialsPath(env)`. */
  static fromEnv(env: Env): CredentialStore {
    return new CredentialStore(resolveCredentialsPath(env));
  }

  /**
   * What is stored under `name`, for use, or undefined. What `config set` would refuse (the file was
   * edited by hand: blank, a line break, an escape sequence, a character no header can carry) is a
   * `CredentialsError` naming the file and the fix.
   */
  stored(name: string): StoredCredential | undefined {
    const all = this.read();
    if (!Object.hasOwn(all, name)) return undefined;
    const entry = all[name]!;
    const value = typeof entry === "string" ? credentialValue(name, entry) : undefined;
    const reason = typeof entry === "string" ? credentialProblem(name, value!) : helperProblem(entry.helper);
    if (reason !== undefined) {
      throw new CredentialsError(`The ${name} stored in ${this.path} cannot be used: ${reason} ${PROGRAM} config set ${name} replaces it.`);
    }
    return typeof entry === "string" ? { value: value! } : { helper: entry.helper };
  }

  /**
   * Every stored name, sorted, each a credential name: a hand-edited name that is not one (it may
   * hold control characters) is a `CredentialsError` naming the file.
   */
  names(): string[] {
    const names = Object.keys(this.read()).sort();
    for (const name of names) {
      if (!NAME.test(name)) {
        throw new CredentialsError(`The credentials file ${this.path} holds ${JSON.stringify(name)}, which is not a credential name; remove it by hand.`);
      }
    }
    return names;
  }

  /** Store `value` under `name`, replacing a value or a helper. */
  set(name: string, value: string): void {
    this.put(name, value, credentialProblem(name, value));
  }

  /** Store the command that prints the credential `name`, replacing a value or a helper. */
  setHelper(name: string, command: string): void {
    this.put(name, { helper: command }, helperProblem(command));
  }

  private put(name: string, entry: string | { helper: string }, reason: string | undefined): void {
    if (!NAME.test(name)) throw new UsageError(`Not a credential name: expected lower-case words joined by hyphens, like ${CREDENTIALS[0]!.name}.`);
    if (reason !== undefined) throw new UsageError(`${reason} Nothing was stored.`);
    this.locked(() => this.write({ ...this.read(), [name]: entry }));
  }

  /** Remove `name`; false when it was not stored. The file goes when nothing is left in it. */
  unset(name: string): boolean {
    // Nothing to remove: no lock, and no directory created for it.
    if (!Object.hasOwn(this.read(), name)) return false;
    return this.locked(() => {
      const all = this.read();
      if (!Object.hasOwn(all, name)) return false;
      delete all[name];
      if (Object.keys(all).length > 0) {
        this.write(all);
        return true;
      }
      try {
        rmSync(this.path);
      } catch (err) {
        throw this.writeError(err);
      }
      return true;
    });
  }

  /**
   * Run `fn` (a read-modify-write) holding `credentials.lock` beside the file, so two `config set`
   * at the same time cannot both log "Stored" while one value is lost. The lock is created
   * exclusively; a held one is retried for `LOCK_WAIT_MS`, then the call fails and nothing is
   * changed. A lock older than `LOCK_STALE_MS` was left by a crash and is taken over.
   */
  private locked<T>(fn: () => T): T {
    const lock = `${this.path}.lock`;
    try {
      this.ensureDirectory();
    } catch (err) {
      throw this.writeError(err);
    }
    const start = this.#now();
    for (;;) {
      try {
        writeFileSync(lock, `${process.pid}\n`, { mode: 0o600, flag: "wx" });
        break;
      } catch (err) {
        if (codeOf(err) !== "EEXIST") throw this.writeError(err);
      }
      let age: number;
      try {
        age = this.#now() - statSync(lock).mtimeMs;
      } catch {
        continue; // released in the meantime: try again at once
      }
      if (age > LOCK_STALE_MS) {
        rmSync(lock, { force: true });
        continue;
      }
      if (this.#now() - start >= LOCK_WAIT_MS) {
        throw new CredentialsError(`Another ${PROGRAM} config is writing ${this.path}; try again.`);
      }
      this.#sleep(LOCK_RETRY_MS);
    }
    try {
      return fn();
    } finally {
      rmSync(lock, { force: true });
    }
  }

  /**
   * The file's directory, created with mode 0700, and tightened to it when others could read it. A
   * directory that is a symbolic link is refused, as a linked file is: the chmod would change the
   * mode of whatever the link points to (a dotfiles or shared directory), silently.
   */
  private ensureDirectory(): void {
    const dir = dirname(this.path);
    let linked = false;
    try {
      linked = lstatSync(dir).isSymbolicLink();
    } catch (err) {
      if (codeOf(err) !== "ENOENT") throw err;
    }
    if (linked) {
      throw new CredentialsError(
        `${dir} is a symbolic link; the credentials file is kept only in a real directory, whose mode is set to 0700 — replace the link with a directory.`,
      );
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32" && (statSync(dir).mode & 0o077) !== 0) chmodSync(dir, 0o700);
  }

  private read(): FileContent {
    // lstat, not exists: a link — dangling or not — is refused, not taken for "no file".
    let stats;
    try {
      stats = lstatSync(this.path);
    } catch (err) {
      if (codeOf(err) === "ENOENT") return {};
      throw new CredentialsError(`Could not read the credentials file ${this.path}: ${reasonOf(err)}`, { cause: err });
    }
    if (stats.isSymbolicLink()) {
      throw new CredentialsError(
        `${this.path} is a symbolic link; a credentials file is never read through a link (it could point anywhere): replace the link ` +
          `with the file itself, or remove it and store ${CREDENTIALS.map((spec) => spec.name).join(", ")} again with \`${PROGRAM} config set\`.`,
      );
    }
    if (!stats.isFile()) throw new CredentialsError(`${this.path} is not a regular file; it cannot be the credentials file.`);
    if (process.platform !== "win32") {
      if (stats.uid !== process.getuid?.()) {
        throw new CredentialsError(`The credentials file ${this.path} belongs to another user; it is not read.`);
      }
      if ((stats.mode & 0o077) !== 0) {
        throw new CredentialsError(
          `The credentials file ${this.path} can be read by others (mode ${(stats.mode & 0o777).toString(8)}); ` +
            `it is not used until only you can: chmod 600 ${this.path}`,
        );
      }
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.path, "utf8"));
    } catch {
      // The parser's message quotes the text around the error, a secret perhaps: no cause.
      throw new CredentialsError(`The credentials file ${this.path} is not valid JSON; fix it, or remove it and set the values again.`);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || !Object.values(parsed).every(isFileEntry)) {
      throw new CredentialsError(`The credentials file ${this.path} is not an object of names and strings (or { "helper": "<command>" }).`);
    }
    return { ...(parsed as FileContent) };
  }

  /**
   * Replace the file atomically: a temporary file beside it, created with mode 0600 and
   * exclusively, renamed over it. A crash leaves the old file or the new one, never half of
   * either, and at no moment is a secret in a file others can read.
   */
  private write(all: FileContent): void {
    const temporary = `${this.path}.tmp-${process.pid}`;
    const sorted = Object.fromEntries(Object.entries(all).sort(([a], [b]) => (a < b ? -1 : 1)));
    try {
      // Left by a run of the same pid that crashed between the two steps.
      rmSync(temporary, { force: true });
      writeFileSync(temporary, JSON.stringify(sorted, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      renameSync(temporary, this.path);
    } catch (err) {
      rmSync(temporary, { force: true });
      throw this.writeError(err);
    }
  }

  private writeError(err: unknown): CredentialsError {
    return new CredentialsError(`Could not write the credentials file ${this.path}: ${reasonOf(err)}`, { cause: err });
  }
}

function isFileEntry(entry: unknown): boolean {
  if (typeof entry === "string") return true;
  return typeof entry === "object" && entry !== null && Object.keys(entry).join() === "helper" && typeof (entry as { helper: unknown }).helper === "string";
}

/**
 * The secret in the file at `path`, one trailing line break dropped, or undefined when there is no
 * file. The owner and mode of a mounted secret are the orchestrator's (root's, 0444), and Kubernetes
 * mounts it as a link, so neither is checked; but it must be a regular file (a FIFO or a device
 * would block or never end) of at most `MAX_SECRET_FILE_BYTES`, in UTF-8. `what` names it in errors.
 */
function readSecretFile(path: string, what: string): string | undefined {
  let fd: number;
  try {
    // Non-blocking: opening a FIFO nobody writes to would wait forever.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    if (codeOf(err) === "ENOENT") return undefined;
    throw new CredentialsError(`Could not read ${what}: ${reasonOf(err)}`, { cause: err });
  }
  try {
    if (!fstatSync(fd).isFile()) throw new CredentialsError(`${what} is not a regular file.`);
    const buffer = Buffer.alloc(MAX_SECRET_FILE_BYTES + 1);
    let length = 0;
    for (let n = -1; n !== 0 && length < buffer.length; length += n) n = readSync(fd, buffer, length, buffer.length - length, null);
    if (length > MAX_SECRET_FILE_BYTES) throw new CredentialsError(`${what} is larger than ${MAX_SECRET_FILE_BYTES} bytes; it should hold the secret alone.`);
    return decodeSecret(buffer.subarray(0, length), what).replace(/\r?\n$/, "");
  } catch (err) {
    if (err instanceof CredentialsError) throw err;
    throw new CredentialsError(`Could not read ${what}: ${reasonOf(err)}`, { cause: err });
  } finally {
    closeSync(fd);
  }
}

/** `bytes` as UTF-8; anything else would be sent as another secret than the one stored. */
function decodeSecret(bytes: Uint8Array, what: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new CredentialsError(`${what} is not valid UTF-8 text.`);
  }
}

/** How long a helper may take (ms): the time to unlock a password manager. */
export const HELPER_TIMEOUT_MS = 60_000;

/** How long after its exit a helper's stdout may stay open (ms), held by a process it left behind. */
const HELPER_DRAIN_MS = 250;

/** How a helper is run. */
export interface HelperOptions {
  /**
   * Where the helper's stderr goes. `inherit`, to the terminal: its own prompt can show there (the
   * CLI). `ignore` where stderr is a log of records and nobody could answer (the MCP server).
   */
  stderr: "inherit" | "ignore";
  /** Unset, `HELPER_TIMEOUT_MS`. */
  timeoutMs?: number | undefined;
}

/**
 * The first line `command` prints, run once through `/bin/sh -c` without stdin. A failure to run,
 * a non-zero exit, a timeout, an empty or an overlong line is a `CredentialsError` that names the
 * command, never what it printed.
 */
export function runHelper(command: string, options: HelperOptions): Promise<string> {
  const what = `The credential helper \`${command}\``;
  return new Promise((resolvePromise, reject) => {
    const child = spawn("/bin/sh", ["-c", command], { stdio: ["ignore", "pipe", options.stderr] });
    const stdout = child.stdout!;
    const chunks: Buffer[] = [];
    let length = 0;
    let drain: NodeJS.Timeout | undefined;
    const settle = (finish: () => void): void => {
      clearTimeout(timer);
      clearTimeout(drain);
      child.removeAllListeners();
      child.on("error", () => {});
      stdout.destroy();
      finish();
    };
    const fail = (reason: string): void => settle(() => reject(new CredentialsError(`${what} ${reason}`)));
    const timeoutMs = options.timeoutMs ?? HELPER_TIMEOUT_MS;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      fail(`did not finish within ${timeoutMs / 1000} s.`);
    }, timeoutMs);
    const done = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (code !== 0) return fail(code === null ? `was ended by ${signal}.` : `failed (exit ${code}).`);
      const output = Buffer.concat(chunks);
      const end = output.indexOf("\n");
      if (end < 0 && length > MAX_SECRET_FILE_BYTES) return fail(`printed a line longer than ${MAX_SECRET_FILE_BYTES} bytes.`);
      let line: string;
      try {
        line = decodeSecret(end < 0 ? output : output.subarray(0, end), `${what}: its output`).replace(/\r$/, "");
      } catch (err) {
        return settle(() => reject(err));
      }
      if (line.trim() === "") return fail("printed nothing on its first line.");
      settle(() => resolvePromise(line));
    };
    // Only the start is kept (a password entry's notes may follow); the rest is read and dropped,
    // so the helper never fails on a closed pipe.
    stdout.on("data", (chunk: Buffer) => {
      if (length <= MAX_SECRET_FILE_BYTES) chunks.push(chunk.subarray(0, MAX_SECRET_FILE_BYTES + 1 - length));
      length += chunk.length;
    });
    child.on("error", (err) => fail(`could not be run: ${reasonOf(err)}`));
    child.on("exit", (code, signal) => {
      drain = setTimeout(() => done(code, signal), HELPER_DRAIN_MS);
    });
    child.on("close", done);
  });
}

/** Which source gave a credential. */
export type CredentialOrigin = "run" | "systemd" | "file";

/** Where one credential came from, for a message; never its value. */
export interface CredentialPlace {
  kind: "flag" | "env" | "env-file" | "systemd" | "file" | "helper";
  /** `--password-stdin`, `DIP_API_KEY`, `/run/secrets/key (DIP_API_KEY_FILE)`, the credentials file's path. */
  where: string;
}

/** What `resolveCredentials` found: every value from one source. */
export interface ResolvedCredentials {
  origin: CredentialOrigin;
  /** name -> value, checked and ready to send. */
  values: Record<string, string>;
  /** name -> where it came from. */
  places: Record<string, CredentialPlace>;
}

/** What `resolveCredentials` looks with. */
export interface CredentialLookup {
  env: Env;
  /** Credentials the command line gave (a flag's value, or what `--password-stdin` read). */
  flags?: Readonly<Record<string, { value: string; flag: string } | undefined>> | undefined;
  /** The credentials file; unset, none is read (every test that does not ask for one). */
  store?: CredentialStore | undefined;
  /**
   * Which of the credentials a source gives are used (a token instead of a username and password),
   * or a throw where the choice is an error. Called before any value is read, so a helper that is
   * not needed is not run. Unset, all of them.
   */
  choose?: ((places: Readonly<Record<string, CredentialPlace>>, origin: CredentialOrigin) => readonly string[]) | undefined;
  /** Told every value the moment it is read, before it is checked: a secret of the run from then on. */
  onSecret: (value: string) => void;
  /** How a helper is run. */
  helper: HelperOptions;
}

/** One credential of a source, not read yet. */
interface Candidate {
  place: CredentialPlace;
  read: () => string | Promise<string>;
  /** The error for a value that cannot be used. */
  refuse: (reason: string) => Error;
}

/** A variable's value; blank counts as unset. */
function variable(env: Env, name: string): string | undefined {
  const value = env[name];
  return value === undefined || value.trim() === "" ? undefined : value;
}

/** What the run itself gives of `spec`: a flag, else its variable, else the file `<variable>_FILE` names. */
function fromRun(spec: CredentialSpec, lookup: CredentialLookup): Candidate | undefined {
  const flag = lookup.flags?.[spec.name];
  if (flag !== undefined) {
    return {
      place: { kind: "flag", where: flag.flag },
      read: () => flag.value,
      refuse: (reason) => new UsageError(`The ${spec.name} from ${flag.flag} cannot be used: ${reason}`),
    };
  }
  const fileVariable = `${spec.env}_FILE`;
  const value = variable(lookup.env, spec.env);
  const path = variable(lookup.env, fileVariable);
  if (value !== undefined && path !== undefined) {
    throw new UsageError(`${spec.env} and ${fileVariable} are both set; unset one of them.`);
  }
  if (value !== undefined) {
    return {
      place: { kind: "env", where: spec.env },
      read: () => value,
      refuse: (reason) => new UsageError(`The ${spec.name} in the environment variable ${spec.env} cannot be used: ${reason}`),
    };
  }
  if (path === undefined) return undefined;
  const where = `${path} (${fileVariable})`;
  return {
    place: { kind: "env-file", where },
    read: () => {
      const secret = readSecretFile(path, `The secret file ${where}`);
      if (secret === undefined) throw new CredentialsError(`The secret file ${where} does not exist.`);
      return secret;
    },
    refuse: (reason) => new CredentialsError(`The ${spec.name} in ${where} cannot be used: ${reason}`),
  };
}

/** What systemd passed the service of `spec` (`LoadCredential=<name>:<path>`). */
function fromSystemd(spec: CredentialSpec, lookup: CredentialLookup): Candidate | undefined {
  const directory = variable(lookup.env, "CREDENTIALS_DIRECTORY");
  if (directory === undefined) return undefined;
  const where = `${join(directory, spec.name)} ($CREDENTIALS_DIRECTORY)`;
  const secret = readSecretFile(join(directory, spec.name), `The systemd credential ${where}`);
  if (secret === undefined) return undefined;
  return {
    place: { kind: "systemd", where },
    read: () => secret,
    refuse: (reason) => new CredentialsError(`The ${spec.name} in ${where} cannot be used: ${reason}`),
  };
}

/** What the credentials file holds of `spec`. */
function fromFile(spec: CredentialSpec, lookup: CredentialLookup): Candidate | undefined {
  const { store } = lookup;
  const stored = store?.stored(spec.name);
  if (store === undefined || stored === undefined) return undefined;
  if (stored.helper === undefined) {
    // stored() has checked the value, so it is never refused again.
    return { place: { kind: "file", where: store.path }, read: () => stored.value, refuse: (reason) => new CredentialsError(reason) };
  }
  const { helper } = stored;
  return {
    place: { kind: "helper", where: store.path },
    read: () => runHelper(helper, lookup.helper),
    refuse: (reason) => new CredentialsError(`The credential helper \`${helper}\` (${store.path}) gave a ${spec.name} that cannot be used: ${reason}`),
  };
}

/**
 * The API's credentials from the first source that gives any (see the top of this file), or
 * undefined. Every value is checked before it is returned; one that cannot be used is an error
 * naming where it came from, never a reason to try the next source, and never its value.
 */
export async function resolveCredentials(lookup: CredentialLookup): Promise<ResolvedCredentials | undefined> {
  for (const [origin, find] of [["run", fromRun], ["systemd", fromSystemd], ["file", fromFile]] as const) {
    const found = new Map<string, Candidate>();
    for (const spec of CREDENTIALS) {
      const candidate = find(spec, lookup);
      if (candidate !== undefined) found.set(spec.name, candidate);
    }
    if (found.size === 0) continue;
    const offered = Object.fromEntries([...found].map(([name, { place }]) => [name, place]));
    const result: ResolvedCredentials = { origin, values: {}, places: {} };
    for (const name of lookup.choose?.(offered, origin) ?? found.keys()) {
      const { place, read, refuse } = found.get(name)!;
      const value = credentialValue(name, await read());
      lookup.onSecret(value);
      const reason = credentialProblem(name, value);
      if (reason !== undefined) throw refuse(reason);
      result.values[name] = value;
      result.places[name] = place;
    }
    return result;
  }
  return undefined;
}
