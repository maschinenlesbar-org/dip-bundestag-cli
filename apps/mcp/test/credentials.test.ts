// Where the server finds the API's credentials (api.ts's `findCredentials`): the variable, the file
// its _FILE variable names, and the credentials file only when it is allowed to read it. The kit, the
// same in every repository whose API needs credentials. Everything is in a scratch directory, and
// nothing reaches the network; how the server uses what it found is conformance M11's.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CredentialStore } from "@maschinenlesbar.org/dip-bundestag-client/internal/credentials";
import { CREDENTIALS, PROGRAM } from "@maschinenlesbar.org/dip-bundestag-client/internal/credentials-spec";
import { findCredentials, type CredentialContext } from "../src/mcp/credentials.js";

const { name, env: variable } = CREDENTIALS[0]!;
const SECRET = "Mcp0Tst.0123456789abcdefghijklmnopqrstu";
const posix = { skip: process.platform === "win32" };

async function find(env: Record<string, string>, credentialsFile = false) {
  const context: CredentialContext = {
    env,
    credentialsFile,
    transport: () => Promise.reject(new Error("a test reached for the network")),
    timeoutMs: 1000,
    userAgent: "test",
    maxResponseBytes: 1000,
  };
  return findCredentials!(context);
}

async function scratch(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "mcp-credentials-"));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a credential comes from its variable, the file its _FILE variable names, or systemd, and is a secret of the server", () =>
  scratch(async (dir) => {
    writeFileSync(join(dir, name), `${SECRET}\n`);
    for (const [env, source] of [
      [{ [variable]: SECRET }, variable],
      [{ [`${variable}_FILE`]: join(dir, name) }, `${variable}_FILE`],
      [{ CREDENTIALS_DIRECTORY: dir }, "$CREDENTIALS_DIRECTORY"],
    ] as const) {
      const found = await find(env);
      assert.ok(Object.values(found.clientOptions).includes(SECRET));
      assert.ok(found.secrets.includes(SECRET));
      assert.ok(found.source.includes(source) && !found.source.includes(SECRET), found.source);
    }
    await assert.rejects(find({ [variable]: SECRET, [`${variable}_FILE`]: join(dir, name) }), /are both set/);
  }));

test("the credentials file is read only where the server says so, a helper in it with its stderr kept out of the log", { timeout: 30_000, ...posix }, () =>
  scratch(async (dir) => {
    const env = { XDG_CONFIG_HOME: dir };
    const store = CredentialStore.fromEnv(env);
    store.set(name, SECRET);
    await assert.rejects(find(env), (err: Error) => !err.message.includes(SECRET));
    assert.ok(Object.values((await find(env, true)).clientOptions).includes(SECRET));
    // A helper that writes to the terminal and fails: the error names the command, for the tool's answer.
    store.setHelper(name, "echo prompt >&2; exit 4");
    await assert.rejects(find(env, true), /credential helper `echo prompt >&2; exit 4` failed \(exit 4\)/);
  }));

test("without credentials the error says how to give them, naming the CLI's command", async () => {
  await assert.rejects(find({}), (err: Error) => err.message.includes(variable) && err.message.includes(PROGRAM));
});
