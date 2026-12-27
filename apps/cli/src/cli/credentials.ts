// The CLI's side of the credentials (the kit, the same in every repository whose API needs them):
// how a secret gets in without passing argv — typed at a prompt without echo, or on stdin — and how
// a command stores one. The store and the lookup live with the client, which the CLI and the MCP
// server share (packages/client/src/credentials.ts); re-exported here for the CLI's code and tests.

import { ClientError, UsageError } from "@maschinenlesbar.org/dip-bundestag-client/internal/credentials-spec";
import { CredentialsError, credentialValue, maskCredential, type CredentialStore } from "@maschinenlesbar.org/dip-bundestag-client/internal/credentials";
import { logOf, type CliDeps } from "./io.js";

export * from "@maschinenlesbar.org/dip-bundestag-client/internal/credentials";
export * from "@maschinenlesbar.org/dip-bundestag-client/internal/credentials-spec";

/** The credentials file of this run. A run built without one (a test's) never falls back to the user's. */
export function storeOf(deps: CliDeps): CredentialStore {
  if (deps.credentials === undefined) throw new CredentialsError("This program was built without a credentials file.");
  return deps.credentials();
}

/** Store `raw` under `name` and log where it went, masked: `config set`'s and `obtain-key --save`'s last step. */
export function storeCredential(deps: CliDeps, name: string, raw: string): void {
  const value = credentialValue(name, raw);
  // A secret of this run from here on, like a flag's or a variable's value.
  deps.addSecret?.(value);
  const store = storeOf(deps);
  store.set(name, value);
  logOf(deps).info("config", `Stored ${name} (${maskCredential(value, name)}) in ${store.path}.`);
}

/**
 * The longest secret read from stdin or a prompt (64 KiB). Reading stops beyond it, so an endless
 * input (`< /dev/zero`) cannot grow memory without bound, and a value that could never be sent as a
 * header is not taken.
 */
const MAX_SECRET_BYTES = 64 * 1024;

/**
 * True when `rest`, what followed a line break `brk` in the same read, holds more than the LF of a
 * CR LF and escape sequences (a bracketed-paste end marker).
 */
function moreAfterLineBreak(rest: string, brk: string): boolean {
  const tail = brk === "\r" && rest.startsWith("\n") ? rest.slice(1) : rest;
  // Built from char codes, so the source stays free of control bytes.
  const esc = String.fromCharCode(0x1b);
  const sequences = new RegExp(`${esc}\\[[0-?]*[ -/]*[@-~]|${esc}O.|${esc}`, "g");
  return tail.replace(sequences, "") !== "";
}

function secretTooLong(): Error {
  return new UsageError("The value is longer than 64 KiB; nothing was stored.");
}

/** All of `stdin`, one trailing line break dropped; more than `MAX_SECRET_BYTES` throws `tooLong()`. */
export async function readAll(stdin: NodeJS.ReadableStream, tooLong: () => Error): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    chunks.push(buffer);
    bytes += buffer.length;
    // Room for the line break that is dropped below; leaving the loop destroys the stream.
    if (bytes > MAX_SECRET_BYTES + 2) throw tooLong();
  }
  const value = Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
  if (Buffer.byteLength(value) > MAX_SECRET_BYTES) throw tooLong();
  return value;
}

/**
 * `CliIO.readSecret` over real streams, for `config set`. From a pipe or a file (`< key.txt`) the
 * whole input, one trailing line break dropped. On a terminal the input is read in raw mode, so
 * nothing is echoed: Enter ends it, Backspace takes a character back, Ctrl-C stops (nothing stored)
 * and Ctrl-D ends it like Enter. Escape sequences (arrow keys, bracketed-paste markers) are dropped;
 * any other character, a tab included, is kept, so `config set` refuses what it would refuse from a
 * pipe; a paste with more after its first line break is refused.
 */
export async function readSecretFrom(
  stdin: NodeJS.ReadStream | NodeJS.ReadableStream,
  stderr: Pick<NodeJS.WriteStream, "write">,
  prompt: string,
): Promise<string> {
  const tty = stdin as NodeJS.ReadStream;
  if (tty.isTTY !== true || typeof tty.setRawMode !== "function") return readAll(stdin, secretTooLong);
  stderr.write(prompt);
  return new Promise((resolve, reject) => {
    let value = "";
    // Where an escape sequence stands, across reads: after ESC, inside a CSI (`ESC [`
    // parameters… final, bracketed-paste markers included), before SS3's final (`ESC O x`).
    let escape: "none" | "esc" | "csi" | "ss3" = "none";
    const finish = (error?: Error): void => {
      tty.removeListener("data", onData);
      tty.setRawMode(false);
      tty.pause();
      stderr.write("\n");
      if (error === undefined) resolve(value);
      else reject(error);
    };
    const onData = (chunk: Buffer | string): void => {
      const chars = [...chunk.toString()];
      for (const [i, ch] of chars.entries()) {
        // An arrow key or a paste marker is a keystroke, not part of the value.
        if (escape === "csi") {
          if (ch >= "@" && ch <= "~") escape = "none";
          continue;
        }
        if (escape === "ss3") {
          escape = "none";
          continue;
        }
        if (escape === "esc") {
          escape = ch === "[" ? "csi" : ch === "O" ? "ss3" : "none";
          if (escape !== "none") continue;
        }
        if (ch === "\u001b") {
          escape = "esc";
          continue;
        }
        if (ch === "\r" || ch === "\n") {
          // A paste with more after its first line break: storing the first line alone
          // would keep a value the user did not mean, and leave the rest to the shell.
          if (moreAfterLineBreak(chars.slice(i + 1).join(""), ch)) {
            return finish(new UsageError("The value holds a line break; nothing was stored."));
          }
          return finish();
        }
        if (ch === "\u0004") return finish();
        if (ch === "\u0003") return finish(new ClientError("Interrupted; nothing was stored."));
        if (ch === "\u007f" || ch === "\b") value = [...value].slice(0, -1).join("");
        // Any other character is kept, a tab or a control character included, so the
        // value is refused as the same input from a pipe is, not silently changed.
        else value += ch;
        if (value.length > MAX_SECRET_BYTES) return finish(secretTooLong());
      }
    };
    tty.setRawMode(true);
    tty.resume();
    tty.on("data", onData);
  });
}
