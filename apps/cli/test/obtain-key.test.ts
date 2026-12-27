// `obtain-key` for DIP. The Bundestag rotates its published key, so the command
// reads it at run time and verifies it before printing. These tests pin the
// rules that matter: read the help document DIP itself serves, fall back to the
// community mirror, and never hand back a key known to be dead.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CredentialStore } from "../src/cli/credentials.js";
import { run } from "../src/cli/run.js";
import { DipClient } from "@maschinenlesbar.org/dip-bundestag-client/internal/client";
import type { CliDeps } from "../src/cli/io.js";
import type { HttpRequest, HttpResponse } from "@maschinenlesbar.org/dip-bundestag-client/internal/http";
import {
  API_KEY_ENV_VAR,
  KEY_SOURCE_URL,
  KEY_SOURCE_FALLBACK_URL,
  extractKeyCandidates,
  obtainKey,
} from "@maschinenlesbar.org/dip-bundestag-client/internal/obtain-key";
import { DipError, DipNetworkError, DipValidationError } from "@maschinenlesbar.org/dip-bundestag-client/internal/errors";
import { makeMockTransport, rawResponse, jsonResponse, untimed } from "./helpers.js";

const KEY = "R2BZaee.DjdCyihKZMf8AOjtScubP2EVydegzjmBIQ";
const STALE_KEY = "OSOegLs.PR2lwJ1dwCeje9vTj7FPOt3hvpYKtwKkhw";

/** The shape DIP's content service actually serves for the help page. */
const HELP_DOC = JSON.stringify({
  id: "help-api",
  data: {
    label: "API",
    content: [
      "<p>Zur Nutzung ist ein API-Key notwendig. Der zunächst bis Ende Mai 2027 " +
        `gültige API-Key lautet:<br />${KEY}</p>`,
    ],
  },
});
/** The fallback mirror states it in an Authorization header example. */
const README_DOC = `Send it as \`Authorization: ApiKey ${STALE_KEY}\` on every request.`;

/**
 * Serve each source its real document, then answer verification per key:
 * anything in `accept` authenticates, everything else is rejected with 401.
 */
function responder(accept: readonly string[], verifyStatus = 401) {
  return (req: HttpRequest): HttpResponse => {
    if (req.url === KEY_SOURCE_URL) return rawResponse(HELP_DOC, "application/json");
    if (req.url === KEY_SOURCE_FALLBACK_URL) return rawResponse(README_DOC, "text/plain");
    const sent = req.headers?.["Authorization"];
    return accept.some((k) => sent === `ApiKey ${k}`)
      ? jsonResponse({ numFound: 0, documents: [] })
      : rawResponse("denied", "text/plain", verifyStatus);
  };
}

function makeCli(r: (req: HttpRequest) => HttpResponse) {
  const out: string[] = [];
  const err: string[] = [];
  const mt = makeMockTransport(r);
  const deps: CliDeps = {
    io: {
      out: (s) => out.push(s),
      err: (s) => err.push(s),
      writeFile: () => {},
      outBinary: () => {},
    },
    createClient: (opts) => new DipClient({ ...opts, transport: mt.transport }),
    env: {},
    transport: mt.transport,
  };
  return { deps, out, err, mt };
}

test("extractKeyCandidates reads the key out of DIP's own help document", () => {
  assert.deepEqual(extractKeyCandidates(HELP_DOC), [KEY]);
});

test("extractKeyCandidates reads the Authorization-header form too", () => {
  assert.deepEqual(extractKeyCandidates(README_DOC), [STALE_KEY]);
});

test("extractKeyCandidates prefers the labelled key over other token-shaped text", () => {
  const noisy = `<p>build.a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6</p><p>API-Key lautet:<br />${KEY}</p>`;
  assert.equal(extractKeyCandidates(noisy)[0], KEY);
});

test("obtainKey reads DIP's help document first and verifies the key", async () => {
  const mt = makeMockTransport(responder([KEY]));
  const result = await obtainKey({ transport: mt.transport });
  assert.equal(result.key, KEY);
  assert.equal(result.sourceUrl, KEY_SOURCE_URL);
  assert.equal(result.verified, true);
  // Two requests: read the help document, then prove the key works.
  assert.equal(mt.calls.length, 2);
  assert.equal(mt.calls[0]?.url, KEY_SOURCE_URL);
  assert.equal(mt.calls[1]?.headers?.["Authorization"], `ApiKey ${KEY}`);
});

test("obtainKey falls back to the mirror when the help document is unreachable", async () => {
  const base = responder([STALE_KEY]);
  const mt = makeMockTransport((req) =>
    req.url === KEY_SOURCE_URL ? rawResponse("gone", "text/plain", 503) : base(req),
  );
  const result = await obtainKey({ transport: mt.transport });
  assert.equal(result.key, STALE_KEY);
  assert.equal(result.sourceUrl, KEY_SOURCE_FALLBACK_URL);
  assert.equal(result.verified, true);
});

test("obtainKey skips a source whose key the API rejects and tries the next", async () => {
  // The regression this command exists for, inverted: the help doc is stale and
  // only the mirror's key still authenticates.
  const mt = makeMockTransport(responder([STALE_KEY]));
  const result = await obtainKey({ transport: mt.transport });
  assert.equal(result.key, STALE_KEY);
  assert.equal(result.sourceUrl, KEY_SOURCE_FALLBACK_URL);
});

test("obtainKey refuses when no published key is accepted", async () => {
  const mt = makeMockTransport(responder([]));
  await assert.rejects(
    () => obtainKey({ transport: mt.transport }),
    (err: unknown) => {
      assert.ok(err instanceof DipError);
      assert.match(err.message, /no longer accepted/);
      assert.match(err.message, /dip\.bundestag\.de/);
      return true;
    },
  );
});

test("obtainKey reports a non-auth failure as the API being unwell, not a bad key", async () => {
  const mt = makeMockTransport(responder([], 500));
  await assert.rejects(
    () => obtainKey({ transport: mt.transport }),
    (err: unknown) => {
      assert.ok(err instanceof DipError);
      assert.match(err.message, /Could not verify the key/);
      return true;
    },
  );
});

test("obtainKey with verify:false skips the check and flags it", async () => {
  const mt = makeMockTransport(responder([]));
  const result = await obtainKey({ transport: mt.transport, verify: false });
  assert.equal(result.key, KEY);
  assert.equal(result.verified, false);
  assert.equal(mt.calls.length, 1);
});

test("obtainKey honours an explicit sourceUrl instead of the default chain", async () => {
  const mt = makeMockTransport(responder([STALE_KEY]));
  const result = await obtainKey({
    transport: mt.transport,
    sourceUrl: KEY_SOURCE_FALLBACK_URL,
  });
  assert.equal(result.sourceUrl, KEY_SOURCE_FALLBACK_URL);
  assert.equal(mt.calls[0]?.url, KEY_SOURCE_FALLBACK_URL);
});

test("obtainKey throws when no source states a key", async () => {
  const mt = makeMockTransport(() => rawResponse("# no key here", "text/plain"));
  await assert.rejects(() => obtainKey({ transport: mt.transport }), DipError);
});

test("obtain-key prints only the key on stdout, provenance on stderr", async () => {
  const cli = makeCli(responder([KEY]));
  const code = await run(["obtain-key"], cli.deps);
  assert.equal(code, 0);
  assert.deepEqual(cli.out, [KEY]);
  assert.match(cli.err.join("\n"), /verified it against the live API/);
  assert.match(cli.err.join("\n"), /content\.dip\.bundestag\.de/);
});

test("obtain-key --export emits a quoted, eval-safe export line", async () => {
  const cli = makeCli(responder([KEY]));
  const code = await run(["obtain-key", "--export"], cli.deps);
  assert.equal(code, 0);
  assert.deepEqual(cli.out, [`export ${API_KEY_ENV_VAR}='${KEY}'`]);
});

test("obtain-key --save stores the verified key, replaces the old one and shows neither", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dip-save-"));
  try {
    const store = new CredentialStore(join(dir, "dip-bundestag", "credentials"));
    store.set("api-key", STALE_KEY);
    // A rejected key is never stored, and the stored one stays.
    const dead = makeCli(responder([]));
    assert.equal(await run(["obtain-key", "--save"], { ...dead.deps, credentials: () => store }), 1);
    assert.equal(store.stored("api-key")?.value, STALE_KEY);

    const cli = makeCli(responder([KEY]));
    assert.equal(await run(["obtain-key", "--save"], { ...cli.deps, credentials: () => store }), 0);
    assert.equal(store.stored("api-key")?.value, KEY);
    assert.deepEqual(cli.out, []);
    const err = untimed(cli.err.join("\n"));
    assert.match(err, /^INFO  \[dip\.config\] Stored api-key \(.+….+\) in .*credentials\.$/m);
    assert.ok(!err.includes(KEY) && !err.includes(STALE_KEY), err);

    // The next run uses it.
    const next = makeCli(responder([KEY]));
    assert.equal(await run(["vorgang", "list"], { ...next.deps, credentials: () => store }), 0);
    assert.equal(next.mt.last().headers?.["Authorization"], `ApiKey ${KEY}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("obtain-key --save with --export, or without a credentials file, fails before any request", async () => {
  const both = makeCli(responder([KEY]));
  assert.equal(await run(["obtain-key", "--save", "--export"], both.deps), 2);
  const none = makeCli(responder([KEY]));
  assert.equal(await run(["obtain-key", "--save"], none.deps), 1);
  for (const cli of [both, none]) {
    assert.equal(cli.mt.calls.length, 0);
    assert.deepEqual(cli.out, []);
  }
});

test("a rejected key exits non-zero and prints nothing on stdout", async () => {
  const cli = makeCli(responder([]));
  const code = await run(["obtain-key"], cli.deps);
  assert.notEqual(code, 0);
  assert.deepEqual(cli.out, []);
});

test("--no-verify prints the candidate but warns loudly on stderr", async () => {
  const cli = makeCli(responder([]));
  const code = await run(["obtain-key", "--no-verify"], cli.deps);
  assert.equal(code, 0);
  assert.deepEqual(cli.out, [KEY]);
  // A WARN record, not INFO: a log filter on WARN and up must see that the key was never
  // checked (exploratory 2026-10-15, bug 5).
  assert.match(untimed(cli.err.join("\n")), /^WARN  \[dip\.obtain-key\] Obtained the key from .* WITHOUT verifying/m);
});

// The verification request carries the candidate key, so a non-http(s) base URL
// is refused before anything is sent, whatever transport is injected.
test("obtainKey rejects a non-http(s) base URL before any request", async () => {
  const mt = makeMockTransport(responder([KEY]));
  await assert.rejects(
    () => obtainKey({ transport: mt.transport, baseUrl: "file:///etc/passwd" }),
    DipValidationError,
  );
  assert.equal(mt.calls.length, 0);
});

test("obtain-key rejects --base-url file:///etc/passwd before any request", async () => {
  const cli = makeCli(responder([KEY]));
  const code = await run(["--base-url", "file:///etc/passwd", "obtain-key"], cli.deps);
  assert.notEqual(code, 0);
  assert.equal(cli.mt.calls.length, 0);
  assert.match(cli.err.join(""), /--base-url/);
});

test("obtainKey applies the client's default timeout and size cap to every request", async () => {
  const mt = makeMockTransport(responder([KEY]));
  await obtainKey({ transport: mt.transport });
  assert.equal(mt.calls.length, 2);
  for (const call of mt.calls) {
    assert.equal(call.timeoutMs, 30_000);
    assert.equal(call.maxResponseBytes, 100 * 1024 * 1024);
  }
});

test("obtainKey passes explicit limits on, and 0 disables them", async () => {
  const mt = makeMockTransport(responder([KEY]));
  await obtainKey({ transport: mt.transport, timeoutMs: 5000, maxResponseBytes: 4096 });
  assert.ok(mt.calls.every((c) => c.timeoutMs === 5000 && c.maxResponseBytes === 4096));
  const unlimited = makeMockTransport(responder([KEY]));
  await obtainKey({ transport: unlimited.transport, timeoutMs: 0, maxResponseBytes: 0 });
  // As in the API client: a 0 timeout is passed on (the transport arms no timer
  // for it) and a 0 cap is left out.
  assert.ok(unlimited.calls.every((c) => !c.timeoutMs && c.maxResponseBytes === undefined));
});

test("obtain-key hands --timeout and --max-response-bytes to every request", async () => {
  const cli = makeCli(responder([KEY]));
  const code = await run(["--timeout", "1500", "--max-response-bytes", "2048", "obtain-key"], cli.deps);
  assert.equal(code, 0);
  assert.ok(cli.mt.calls.every((c) => c.timeoutMs === 1500 && c.maxResponseBytes === 2048));
});

test("obtainKey falls back to the mirror when the help document fails at network level", async () => {
  const base = responder([STALE_KEY]);
  const mt = makeMockTransport((req) => {
    if (req.url === KEY_SOURCE_URL) {
      throw new DipNetworkError("getaddrinfo ENOTFOUND content.dip.bundestag.de");
    }
    return base(req);
  });
  const result = await obtainKey({ transport: mt.transport });
  assert.equal(result.key, STALE_KEY);
  assert.equal(result.sourceUrl, KEY_SOURCE_FALLBACK_URL);
  assert.equal(result.verified, true);
});

test("obtainKey names every unreachable source in its final error", async () => {
  const mt = makeMockTransport((req) => {
    throw new DipNetworkError(req.url === KEY_SOURCE_URL ? "getaddrinfo ENOTFOUND" : "read ECONNRESET");
  });
  await assert.rejects(
    () => obtainKey({ transport: mt.transport }),
    (err: unknown) => {
      assert.ok(err instanceof DipError);
      assert.match(
        err.message,
        new RegExp(
          `^No usable DIP key: ${KEY_SOURCE_URL} could not be read \\(getaddrinfo ENOTFOUND\\); ` +
            `${KEY_SOURCE_FALLBACK_URL.replace(/\./g, "\\.")} could not be read \\(read ECONNRESET\\)\\.`,
        ),
      );
      return true;
    },
  );
  assert.equal(mt.calls.length, 2);
});

test("a verification request that fails at network level is reported as such, without a key", async () => {
  const base = responder([KEY]);
  const mt = makeMockTransport((req) => {
    if (req.url === KEY_SOURCE_URL) return base(req);
    throw new DipNetworkError("read ECONNRESET");
  });
  await assert.rejects(
    () => obtainKey({ transport: mt.transport }),
    (err: unknown) => {
      assert.ok(err instanceof DipError);
      assert.match(err.message, /^Could not verify the key against https:\/\/search\.dip\.bundestag\.de \(read ECONNRESET\)\. Re-run with --no-verify/);
      assert.doesNotMatch(err.message, new RegExp(KEY));
      return true;
    },
  );
  assert.equal(mt.calls.length, 2);
});

test("obtain-key names a --base-url verification host instead of claiming the live API", async () => {
  const cli = makeCli(responder([KEY]));
  const code = await run(["--base-url", "http://u:secret@localhost:18110/s/ok", "obtain-key"], cli.deps);
  assert.equal(code, 0);
  const err = cli.err.join("\n");
  assert.match(err, /verified it against http:\/\/\*\*\*@localhost:18110\/s\/ok \(--base-url\), not against the live DIP API\./);
  assert.doesNotMatch(err, /secret/);
  assert.equal(cli.mt.calls[1]?.url, "http://localhost:18110/s/ok/api/v1/vorgang");
  assert.equal(cli.mt.calls[1]?.headers?.["Authorization"], `ApiKey ${KEY}`);
});

test("obtain-key warns when it would verify the key over plain http, not with --no-verify", async () => {
  const cli = makeCli(responder([KEY]));
  assert.equal(await run(["--base-url", "http://mirror.test", "obtain-key"], cli.deps), 0);
  assert.deepEqual(
    cli.err.map(untimed).filter((l) => l.startsWith("WARN ")),
    ["WARN  [dip.http] the API key is sent unencrypted to mirror.test (http:, not https:)"],
  );
  assert.deepEqual(cli.out, [KEY]);
  const unverified = makeCli(responder([KEY]));
  assert.equal(await run(["--base-url", "http://mirror.test", "obtain-key", "--no-verify"], unverified.deps), 0);
  // No cleartext warning (the --no-verify note itself is a WARN of dip.obtain-key).
  assert.deepEqual(unverified.err.map(untimed).filter((l) => l.startsWith("WARN  [dip.http]")), []);
});

test("obtain-key refuses -o instead of silently printing the key to the terminal", async () => {
  const cli = makeCli(responder([KEY]));
  const code = await run(["-o", "k.txt", "obtain-key", "--no-verify"], cli.deps);
  assert.equal(code, 2);
  assert.equal(cli.mt.calls.length, 0);
  assert.deepEqual(cli.out, []);
  assert.match(untimed(cli.err.join("\n")), /^ERROR \[dip\.cli\] obtain-key does not write files/);
  // -o - is stdout, which is where the key goes anyway.
  const ok = makeCli(responder([KEY]));
  assert.equal(await run(["-o", "-", "obtain-key"], ok.deps), 0);
  assert.deepEqual(ok.out, [KEY]);
});

test("obtainKey rejects a blank User-Agent before any request, like the client", async () => {
  const mt = makeMockTransport(responder([KEY]));
  await assert.rejects(obtainKey({ transport: mt.transport, userAgent: " " }), DipValidationError);
  assert.equal(mt.calls.length, 0);
});

test("obtain-key rejects a blank --user-agent before any request", async () => {
  const cli = makeCli(responder([KEY]));
  assert.equal(await run(["--user-agent", "", "obtain-key"], cli.deps), 2);
  assert.equal(cli.mt.calls.length, 0);
});

test("a 2xx verification answer that is not a DIP list does not verify the key", async () => {
  const answers: Array<[string, HttpResponse]> = [
    ["error object", jsonResponse({ error: "invalid api key", code: 401 })],
    ["HTML page", rawResponse("<html><body>Welcome to the hotel Wi-Fi</body></html>", "text/html")],
    ["null", jsonResponse(null)],
    ["empty object", jsonResponse({})],
  ];
  for (const [label, answer] of answers) {
    const mt = makeMockTransport((req) => (req.url === KEY_SOURCE_URL ? rawResponse(HELP_DOC, "application/json") : answer));
    await assert.rejects(
      obtainKey({ transport: mt.transport, sourceUrl: KEY_SOURCE_URL, maxRetries: 0 }),
      (err: unknown) => err instanceof DipError && /^Could not verify the key .*not a DIP list/.test(err.message),
      label,
    );
    assert.equal(mt.calls.length, 2, `${label}: no further candidate is tried against a host that answers like this`);
  }
});

test("a 403 from the API is not a verdict on the key: it stops with the real status", async () => {
  const mt = makeMockTransport(responder([], 403));
  await assert.rejects(
    obtainKey({ transport: mt.transport, maxRetries: 0 }),
    (err: unknown) =>
      err instanceof DipError &&
      /^Could not verify the key against https:\/\/search\.dip\.bundestag\.de \(HTTP 403\)\./.test(err.message) &&
      !/401|no longer accepted/.test(err.message),
  );
  // One source read, one verification: no further candidate or source is tried.
  assert.equal(mt.calls.length, 2);
});

test("obtainKey cites the document a redirected source was actually read from", async () => {
  const moved = "https://content.dip.bundestag.de/content-api/v2/help-api";
  const mt = makeMockTransport((req) => {
    if (req.url === KEY_SOURCE_URL) return { status: 301, headers: { location: moved }, body: Buffer.alloc(0) };
    if (req.url === moved) return rawResponse(HELP_DOC, "application/json");
    return jsonResponse({ numFound: 0, documents: [] });
  });
  const got = await obtainKey({ transport: mt.transport, sourceUrl: KEY_SOURCE_URL, maxRetries: 0 });
  assert.equal(got.sourceUrl, moved);
  assert.equal(got.key, KEY);
});

test("only a DIP-shaped key is ever returned: placeholders, flags and escapes are not candidates", () => {
  for (const doc of [
    "Der API-Key lautet: YOUR-API-KEY",
    "API-Key lautet: <your key here>",
    "Authorization: ApiKey --help",
    `API-Key lautet: ${String.fromCharCode(0x1b)}[31mAbCdEfG.${"x".repeat(40)}`,
    "API-Key lautet: AbCdEfG.short",
    "API-Key lautet: AbCdEfG.'; rm -rf / #aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  ]) {
    for (const candidate of extractKeyCandidates(doc)) {
      assert.match(candidate, /^[A-Za-z0-9_-]{6,12}\.[A-Za-z0-9_-]{30,48}$/, `${JSON.stringify(doc)} gave ${JSON.stringify(candidate)}`);
    }
  }
  assert.deepEqual(extractKeyCandidates("Der API-Key lautet: YOUR-API-KEY"), []);
});

test("a labelled key longer than a DIP key is not cut to fit (bug 6, 2026-10-15)", () => {
  // The label pattern had no end boundary: a 52-character body came out as its first 48, which
  // then failed verification as "no longer accepted by DIP (HTTP 401)".
  const long = `LongKey.${"L".repeat(52)}`;
  assert.deepEqual(extractKeyCandidates(`{"x":"API-Key lautet:<br />${long}</p>"}`), []);
  assert.deepEqual(extractKeyCandidates(`Authorization: ApiKey ${long}`), []);
  // A key of the documented shape right before markup or punctuation is still read whole.
  assert.deepEqual(extractKeyCandidates(`API-Key lautet: ${KEY}.`), [KEY]);
  assert.deepEqual(extractKeyCandidates(`API-Key lautet:<br />${KEY}</p>`), [KEY]);
});

test("a key after JSON-escaped markup is read without the escape (bug 7, 2026-10-15)", () => {
  // `…lautet:<br /><key>` (a JSON encoder that escapes < and >) gave the candidate
  // `u003e<key>`; the document is JSON, so its strings are read decoded.
  const escaped = `{"blocks":["\\u003cp\\u003eDer API-Key lautet:\\u003cbr /\\u003e${KEY}\\u003c/p\\u003e"]}`;
  assert.deepEqual(extractKeyCandidates(escaped), [KEY]);
  // \u-escaped letters inside the key itself decode too.
  const inKey = `{"x":"API-Key lautet: ${KEY.slice(0, 3)}\\u00${KEY.charCodeAt(3).toString(16)}${KEY.slice(4)}"}`;
  assert.deepEqual(extractKeyCandidates(inKey), [KEY]);
  // A document that is not JSON is read as text, as before.
  assert.deepEqual(extractKeyCandidates(`# README\nAuthorization: ApiKey ${KEY}`), [KEY]);
});

test("a JSON source nested too deeply to walk is read as text, not a raw RangeError", () => {
  const deep = `${"[".repeat(200000)}"API-Key lautet: ${KEY}"${"]".repeat(200000)}`;
  assert.deepEqual(extractKeyCandidates(deep), [KEY]);
});
