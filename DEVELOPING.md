# Developing & integrating

This document covers `dip-bundestag-cli` as a **TypeScript library**, plus its
architecture, testing and release setup. If you just want to use the
command-line tool, start with the **[README](README.md)** and
**[Usage.md](Usage.md)** instead.

The package ships both a CLI (`dip`) and a typed API client (`DipClient`) for
the [Bundestag DIP API](https://dip.bundestag.de/über-dip/hilfe/api)
(`search.dip.bundestag.de/api/v1`).

**Design goals**

- **Zero runtime HTTP dependencies** — built on Node's built-in `http`/`https`
  (no axios, no fetch polyfill).
- **One small dependency** for the CLI: [`commander`](https://github.com/tj/commander.js).
- **Strongly typed** — typed list envelope; documents exposed as faithful
  `JsonObject`s.
- **Well tested** — unit tests on Node's built-in test runner (`node --test`),
  every HTTP response mocked.

## Build from source

```bash
npm install
npm run build        # compiles every workspace (tsc -b) to its dist/
```

Run the locally built CLI without a global install:

```bash
node apps/cli/dist/src/cli/index.js --help    # or: npm start -- --help
# or, after `npm link --workspace apps/cli`:
dip --help
```

## Library usage

```ts
import { DipClient, DipApiError } from "@maschinenlesbar.org/dip-bundestag-cli";

const client = new DipClient({ apiKey: process.env.DIP_API_KEY });

const filters = { "f.titel": "Klimaschutz" };
const page = await client.vorgaenge.list(filters);
console.log(page.numFound, page.documents.length);
// Repeat the filters with the cursor: DIP does not bind a cursor to its query, so
// `{ cursor }` alone would return the next page of the *unfiltered* list; list()
// refuses it (DipValidationError) unless { allowUnfilteredCursor: true } is passed.
const next = page.cursor ? await client.vorgaenge.list({ ...filters, cursor: page.cursor }) : undefined;

const paper = await client.drucksachen.get("123456");

try {
  await client.vorgaenge.list();
} catch (err) {
  if (err instanceof DipApiError) console.error(err.status, err.detail);
}
```

### Client options

```ts
new DipClient({
  apiKey: process.env.DIP_API_KEY, // Authorization: ApiKey <key>
  baseUrl: "https://search.dip.bundestag.de",
  timeoutMs: 15_000,
  maxRetries: 3,
  maxResponseBytes: 50 << 20,
  userAgent: "my-app/1.0",
  transport: customTransport,
});
```

`bigIntegerKeys` (a set of member names, default none) declares members whose numbers may pass
2^53: such a value is delivered as its exact literal, as a string (`"1858054135406919680"`), whatever
its size; every other number stays exact or a `DipParseError` (see *RawResponse*). DIP sends no
such member, so the client declares none.

Every option may be omitted or given as `undefined`, which means the same (the default),
so the example above compiles under `exactOptionalPropertyTypes` too.

### Resource groups

`client.vorgaenge`, `.vorgangspositionen`, `.drucksachen`, `.drucksacheText`,
`.plenarprotokolle`, `.plenarprotokollText`, `.aktivitaeten`, `.personen` — each
with `.list(params)` and `.get(id)`.

## Authentication internals

DIP requires an `Authorization: ApiKey <key>` header on every request. The key
is **not bundled** — it must be supplied via `apiKey` (library), `--api-key`
(CLI) or one of the sources below, else the `Authorization` header is omitted entirely and
requests return `401`.

Finding the key is the apps' job, with one function of the client, `resolveCredentials`
([`credentials.ts`](packages/client/src/credentials.ts), internal, not part of the library's public
surface), so that the CLI and the MCP server agree. Precedence: *command line > environment variable or its `_FILE` > `$CREDENTIALS_DIRECTORY` > credentials file > none*. The later sources are not
even read once one gives a key, and a key that cannot be used is an error naming its source, never a
reason to try the next. What differs per API (the name, the variable, the rule for a value) is
[`credentials-spec.ts`](packages/client/src/credentials-spec.ts); the rest is the workspace's shared
kit, the same file in every CLI that needs a credential.

- **The credentials file** (`dip config`): JSON of name → value or `{ "helper": "<command>" }`,
  0600 in a 0700 directory, replaced atomically under a lock. It reaches the CLI through
  `CliDeps.credentials`, which only `defaultDeps` sets, and the server only when it runs from its
  bin: a test never reads a user's file.
- **A `_FILE` or systemd credential** is a regular file of at most 4 KiB, in UTF-8, one trailing line
  break dropped. Its owner and mode are not checked: an orchestrator mounts it as root's, 0444, or
  through a link.
- **A helper** runs through `/bin/sh -c` without stdin, 60 s at most; the first line counts. Only one
  the user stored is ever run; nothing here asks a keychain by itself. Its stderr goes to the terminal in
  the CLI, nowhere in the server, whose stderr is the log.
- **Secrets**: a value is handed to `CliDeps.addSecret` before it is checked, and replaced in every
  record from then on.
- **`config set`** reads through `CliIO.readSecret` (`readSecretFrom` in the CLI's `credentials.ts`:
  raw mode without echo on a terminal, the whole input from a pipe, at most 64 KiB either way), never
  from argv. On a terminal it drops escape sequences (arrow keys, bracketed-paste markers), keeps
  every other character (so a tab is refused, as from a pipe) and refuses a paste with more after its
  first line break. `obtain-key --save` stores through the same function.

The Bundestag publishes a **public** key on its
[DIP API help page](https://dip.bundestag.de/über-dip/hilfe/api) (stated there in
2026 as valid until the end of May 2027; check the page for the current key); a
personal key can be requested from `parlamentsdokumentation@bundestag.de`. For CI or
local live testing, take the key from that page and pass it in via `DIP_API_KEY`.

`obtain-key` (`packages/client/src/obtain-key.ts`, exposed as `dip obtain-key` and
`npm run obtain-key`) reads the published key and **verifies it against the live API
before printing it**. Unlike the old `scripts/fetch-api-key.mjs`, this ships with
the package.

**Where the key is read from.** The help page is a React single-page app — its
served HTML holds no key — but the prose it renders is a plain JSON document from
DIP's own content service, and that document states the key:

```
https://content.dip.bundestag.de/content-api/v1/content/help-api
```

That is `KEY_SOURCE_URL`, tried first. The
[bundesAPI README](https://github.com/bundesAPI/dip-bundestag-api) is kept as
`KEY_SOURCE_FALLBACK_URL` and tried only if the help document is unreachable or its
key is rejected; its key has been rejected with `401` since at least 2026-09-15.
Until 2026-09-17 the README was the *only* source, which is why `obtain-key` failed
outright — reading the help document is the fix.

**How a key is picked out of a document.** A JSON document (the help document is one) is read
as its decoded strings, so markup an encoder escaped (`\u003cbr /\u003e`) reads as `<br />`;
anything else, or JSON nested too deeply to walk, as text. `extractKeyCandidates` returns every
key-shaped string (`prefix.body`), labelled forms first: the help document's
`… gültige API-Key lautet:<br />…` and the README's `Authorization: ApiKey …`, then
anything else token-shaped, capped at five per source. Each candidate is verified in
turn, so a reworded sentence degrades to "try the other matches" rather than to
failure. Only a value of that exact shape (`A–Z a–z 0–9 _ -`, 6–12 characters, a
dot, 30–48 characters, ending there: a longer token is no candidate rather than one cut to
fit, which would fail verification as a rejected key) can be a candidate, so a placeholder (`YOUR-API-KEY`), a flag,
punctuation or a terminal escape is never printed as the key, `--no-verify`
included. Only a 401 from the origin that received the key rejects it; any other
status (a 403 from a WAF included), an answer from another origin, or a 2xx that is
not a DIP list is treated as *the API being unwell*, not as a bad key, and aborts
instead of walking the rest. `--no-verify` prints the first candidate unchecked with
a loud warning (the CLI logs it as a `WARN` record of `dip.obtain-key`; a verified key is an
`INFO`). When a source redirects, `sourceUrl` (and the CLI's note) names the
document the key was actually read from.

Do **not** read the portal's own `https://dip.bundestag.de/dip-config.js`
(`portalApiKey`): that is the web front end's internal credential, scoped to the
portal services, and it is rejected with `401` on `/api/v1/`.

**Redirect safety.** Credentials — the API key, the credential headers
(`Authorization`, `X-API-Key`, `Cookie`) and a base URL's `user:password@`, which
goes out as `Authorization: Basic` unless an API key takes that header — are
attached by the engine per hop, never baked into the URL the transport sees. They
go to the base URL's origin only: a same-origin redirect (relative or absolute
`Location`) keeps them; a redirect to another scheme, host or port **drops them**
for the rest of the chain, so your key is never sent to a host other than the one
you targeted. That includes http→https on the same host: DIP answers plain http
with a 301 to https, the key is withheld there, and the resulting 401 says "use an
https base URL" instead of blaming the key (`DipApiError.credentialsDropped`; the
CLI then skips its "check your API key" hint). The transport is told
`redirect: "manual"` (`HttpRequest.redirect`); a transport that follows a redirect
itself and reports a final `url` on another origin fails the request with a
`DipNetworkError`. `obtain-key` only counts an answer from the origin that received
the key as verification. The CLI warns on stderr (a `WARN` record of `dip.http`, once per run, before the first request;
`obtain-key` only when it verifies) whenever the base URL is plain `http:` to a host
other than the loopback interface, naming the API key or userinfo that goes with it
(`cleartextProblem`, exported; `cleartextCredentialsProblem` is its deprecated alias). `apps/cli/test/conformance-p3-redirect-credentials.test.ts`
is the shared check (two local origins, a fetch transport, the http→https hint and
the verification rule). Only 301/302/303/307/308 with a parseable
`Location` are followed, up to `maxRedirects` (5); anything else — another 3xx, a
missing or malformed `Location`, or the limit — is a `DipApiError` whose message
names the target: `redirect to <url> not followed`, plus `(stopped after 5
redirects)` when the limit ended a loop. After a redirect, every message names the request as
the engine shows it, not as it was sent: the `Location` with the base URL's credentials and the
API key scrubbed as the server sent it, then resolved (`shownTarget`). Resolving first would
spell an echoed password anew (`'` as `%27` in a query), which no scrub matches. The request
itself still goes to the `Location` as sent.

## Architecture

The repository is an **npm workspace** with two folders: `apps/` holds the programs it
publishes, `packages/` the libraries they are built from.

```
package.json         # private workspace manifest: no version, never packed
apps/cli/            # @maschinenlesbar.org/dip-bundestag-cli — the published package
  package.json       # its version, bin, files (no workspace package in dependencies)
  src/index.ts       # library entry: re-exports @maschinenlesbar.org/dip-bundestag-client
  src/cli/           # the CLI (below)
  test/              # CLI tests and every conformance-*.test.ts
packages/client/     # @maschinenlesbar.org/dip-bundestag-client — private, shipped inside the CLI's tarball
  src/               # the API client (below)
  test/              # tests that only touch the client, + the transport helpers and fixtures (recorded.ts: recorded answers)
apps/mcp/            # @maschinenlesbar.org/dip-bundestag-mcp — the MCP server, released with the CLI
packages/log/        # the log records (text/jsonl), shared by both apps
tools/image/         # the container images of both apps (build, push, smoke, SBOM)
tools/interop/       # the built MCP server against the official MCP client (own lockfile)
tools/pack/          # prepack/postpack: ship the client (dist/node_modules) and commander in the tarball
tools/bump.mjs       # version bump + commit + tag of every published app (npm run bump)
tsconfig.docs.json   # TypeDoc only: the package entry, with the client read from its sources
```

- **The client is its own package** so the MCP app shares it with the CLI. It is
  never published on its own: `apps/cli`'s `prepack` copies it into
  `apps/cli/dist/node_modules/`, where the CLI's imports find it, and the tarball ships it
  as plain files — so npm lists only commander (bundled) as a dependency, never the
  private client. `apps/cli/package.json` therefore doesn't name the client; prepack finds
  it through `apps/cli/tsconfig.json`'s project references. The library
  entry re-exports the client's `"."`, so `import { DipClient } from
  "@maschinenlesbar.org/dip-bundestag-cli"` is unchanged.
- **The client's exports:** `"."` is the public library surface (`src/index.ts`);
  `"./internal/*"` maps to any module (`…/dip-bundestag-client/internal/engine`) for what
  the CLI needs beyond that; `"./test/*"` reaches the client's test helpers from the CLI's
  tests (not bundled). Only `"."` is part of the library.
- **Dependencies point one way:** the app depends on the client, the client on nothing
  in the workspace. `obtain-key` is split the same way: reading and verifying the key
  (`obtainKey`), the credentials file's store and the lookup of the key are the client's, which both apps use; the
  `dip obtain-key` and `dip config` commands are the CLI's.
- **The version lives in `apps/cli/package.json`** (and, the same, in `apps/mcp/package.json`).
  The root has none; a plain `npm version` at the root is refused. Release with
  `npm run bump -- <patch|minor|major>`, which bumps every published app together, commits (the
  bare version as the message) and tags `vX.Y.Z`.
- **TypeScript:** `tsconfig.base.json` holds the compiler options; every workspace has a
  `tsconfig.json` (`src/`) and a `tsconfig.test.json` (`test/`), and the root
  `tsconfig.json`/`tsconfig.test.json` reference them, built with `tsc -b`.

The client (`packages/client/src/`) and the CLI (`apps/cli/src/`):

```
packages/client/src/
    types.ts     # ListResult (cursor envelope); documents as JsonObject
    query.ts     # dependency-free query-string builder
    filters.ts   # LIST_FILTERS: the f.* filters each list endpoint accepts (OpenAPI 1.5)
    validate.ts  # input rules (…Problem functions) + assertValid
    http.ts      # the Transport interface + default node:http/https transport
    engine.ts    # URL building, retry/backoff, redirects, default headers (auth), decoding, errors
    errors.ts    # DipError / DipApiError / DipNetworkError / DipParseError / DipUsageError / DipValidationError
    client.ts    # DipClient — one generic ResourceGroup per resource (injects Authorization)
    obtain-key.ts # obtainKey(): reads the published key and verifies it against the live API
    credentials.ts # the credentials file, secret files, helpers, resolveCredentials (internal)
    credentials-spec.ts # DIP's credential: name, variable, flag, rule (internal)
    operations.ts # the skills' use cases: trackProcedure / profileMember / readDocument, listRecords / getRecord
    index.ts     # the client's public surface (the library entry re-exports it)
apps/cli/src/cli/
    io.ts        # injectable I/O seam (stdout/stderr/file), the logger and the clock
    log.ts       # the stderr log: records with ts, level, topic; --log-format text|jsonl
    credentials.ts # reading a secret without argv (prompt, stdin), storing one
    limits.ts    # the container's cgroup limits (memory -> response cap, pids)
    shared.ts    # option parsers, global-option resolver (incl. --api-key), JSON renderer
    commands/    # the eight resource command groups (list / get)
    program.ts   # assembles the commander program from injectable deps
    run.ts       # parses argv -> exit code (no process.exit; testable)
    index.ts     # #! bin shim
```

**Design notes**

- The engine accepts `defaultHeaders` merged into every request — the seam used
  to inject `Authorization: ApiKey <key>`. The CLI surfaces it as `--api-key`
  (or `DIP_API_KEY`).
- The eight resources share one generic `ResourceGroup`, so adding a resource is
  a one-line change (plus its filter set in `filters.ts`).
- DIP ignores unknown query keys and then returns the unfiltered list, so the
  library's `list(params)` rejects every key that is not in `LIST_FILTERS` (taken
  from the official OpenAPI description,
  `https://search.dip.bundestag.de/api/v1/openapi.yaml`) or `cursor`, with
  `DipValidationError` before the request (`filterKeyProblem`). The CLI's
  `--filter` uses the same check. When DIP adds a filter, add it there; until
  then `list(params, { allowUnknownFilters: true })` sends it anyway.
- DIP does not keep a page's filters in its cursor either, so `list()` rejects a
  `cursor` sent without any filter (`cursorWithoutFiltersProblem`) unless
  `{ allowUnfilteredCursor: true }` asks for the unfiltered list; the CLI refuses a
  bare `--cursor` as a usage error in a `preAction` hook (before any warning or request).
- The HTTP layer is a single `Transport` function; the default uses
  `node:http`/`node:https` and tests inject a mock.
- The CLI is built around injectable `CliDeps`, so the whole program can be
  driven in-process by tests.

### Library input validation

`apps/cli/test/conformance-p10-strict-filters.test.ts` is the shared check that a filter DIP
would ignore never goes out (unknown, misspelled or `__proto__` keys, blank or non-integer
values, keys spelled differently), that a repeated `--filter` is combined (DIP's OR set), and that
a repeated single-value option is a usage error (`forbidRepeatedOptions`, in `apps/cli`), and so is a
repeated boolean that can be switched both ways (`--no-verify`, an `--x` / `--no-x` pair, `--x [bool]`).

The library owns every rule about what a request may contain; the CLI only turns
argv strings into typed values and calls the same rules. The rules are pure,
exported `…Problem(value)` functions (they return the reason a value is invalid,
or `undefined`). The client enforces them before any request through
`assertValid(name, value, problem)` (`packages/client/src/validate.ts`), which throws
**`DipValidationError`** (`Invalid <name>: <reason>`); a client method rejects
its promise, a constructor throws. `DipValidationError` extends `DipUsageError`,
so `run.ts` maps it to exit 2 and logs it as an `ERROR` record of `dip.cli`. The CLI's commander
parsers call the same functions and turn a reason into commander's
`InvalidArgumentError` (exit 2 too).

What the library rejects:

- **Wrong types** (JavaScript callers): every rule checks the type first, so a
  wrong-typed input is a `DipValidationError`, never a raw `TypeError` — params or
  options that are not a plain object, a filter value that is not a string, finite
  number, boolean or valid Date (`[object Object]`, `NaN`), a `cursor` that is not
  one string, an id that is neither a string nor a non-negative integer, a
  non-string `apiKey`/`userAgent`/`baseUrl`/header value, `defaultHeaders` that are
  not an object, a `transport` or `sleep` that is not a function, and a `sourceUrl`
  for `obtainKey` that is not an absolute http(s) URL.
  `apps/cli/test/conformance-p8-p9-p13-responses-and-errors.test.ts` is the shared check
  (its bad calls use an offline transport, so a call that slipped through could never
  reach the live API). Server text bound for a message (a `detail`, a Content-Type, a charset, a
  redirect target, a transport's text) goes through `sanitizeServerText` (engine.ts): it reads at
  most the first 16 384 characters, drops whole terminal escape sequences, the remaining C0/C1
  controls and DEL and every format character, and folds whitespace to one line, each step a
  linear regex replace (a 16 MB error detail, cleaned one character at a time, exhausted a small
  heap). Answer text the engine rebuilds (`scanNumbers`, the lone-surrogate repair,
  `escapeRawControlCharsInStrings`) is put together in a `TextBuilder` (errors.ts), never one
  `+=` per piece. A server `detail` is cut at 500 characters in a message, never inside a surrogate
  pair (`cutText`), so the message stays well-formed; any other value an own message
  quotes from a server answer or the user's input (a redirect target, a charset or
  Content-Type, a key, an unknown filter, a `--filter` value) at `MAX_QUOTED_LENGTH`
  (200, `cutForMessage`), so `err.message` stays bounded for a library caller. A refused value
  the user typed (an unknown filter, a `--filter` argument, an `-o` value) is quoted with
  `quoteValue`: JSON-quoted, with every invisible or format character, DEL, C1 and U+2028/2029
  escaped (`"a\u200bb"`) and a cut marked after the closing quote; commander's own echo of a
  refused value gets its format characters escaped the same way (`escapeFormatChars` in `run.ts`).
- **Blank list parameters** (`assertNonBlankParams`, called first in every
  `list()`): a blank parameter name, a blank string value, an empty array or a
  blank array element, `cursor` included. DIP treats an empty parameter as no
  filter and answers with the whole unfiltered list. `undefined`/`null` still
  mean "omitted". The CLI's `parseNonEmpty` and `--filter` checks use the same
  `nonEmptyProblem`/`isBlank`, as early parse-time copies.
- **Text filters** (`normalizeText`, for the `TEXT_FILTERS` in every `list()`): the value of a
  filter DIP matches as words or names (`f.titel`, `f.person`, `f.urheber`, `f.deskriptor`,
  `f.sachgebiet`, …) goes out trimmed and in composed Unicode (NFC); a pasted trailing space
  or a decomposed `Müller` matched nothing, with exit 0. Before that `textProblem` refuses a
  value of only invisible characters or combining marks, a lone surrogate, a control character
  but TAB/LF/CR, and a format character but ZWJ/ZWNJ (a zero-width space, a soft hyphen, a bidi
  control), quoting the value visibly (`quoteValue`).
- **Tokens** (`tokenProblem` and `normalizeToken`, for every other known filter: codes such as
  `f.zuordnung`, document numbers, dates; and every `get` id): trimmed and composed, and
  refused with any control or format character, a lone surrogate, or nothing visible. A
  document number pasted with a trailing space found nothing. The repo has no list of DIP's
  code values, so a code is checked for its form only. The cursor is opaque and sent as given;
  a filter sent with `allowUnknownFilters` is checked as text and sent composed. `splitList` and
  `listProblem` are the kit's helpers for a comma-separated list (DIP takes repeated
  parameters, so the CLI has none). The CLI's `--filter` reaches the same `list()`.
- **Integer filters** (`integerFilterProblem`, for the `INTEGER_FILTERS` in every
  `list()`, `allowUnknownFilters` or not): a value of `f.id`, `f.wahlperiode`,
  `f.vorgang` and the other filters DIP's OpenAPI types as integers that is not a
  non-negative safe integer or a string of ASCII digits. DIP answers
  `f.wahlperiode=abc` with `400 … Invalid cursor` and a non-numeric id with 0 hits.
  A whole number past `Number.MAX_SAFE_INTEGER` is refused with its own reason
  (`at most 9007199254740991`); leading zeros don't count towards it.
  The CLI's `--filter` and `--id` parsers call the same function.
- **`get` id** (`idProblem`, in every `get(id)`, on the id trimmed of surrounding
  whitespace, which is also what is sent, an all-digit id without its leading zeros): a blank id (an empty last
  path segment would request the collection endpoint and resolve with the list
  envelope typed as a `Document`), `.` or `..` (`encodeURIComponent` leaves
  them and URL parsing resolves them to the list or the API root), and an id with a `/`
  (sent as `%2F`, which a server or proxy that decodes it reads as more path segments). The message
  names the resource (`Invalid drucksache id: An id is required, e.g. 123456.`);
  the CLI's `get <id>` has no check of its own and prints it as is.
  `RequestEngine.buildUrl` also rejects a dot segment with `DipValidationError`,
  as a backstop for callers of the engine.
- **Engine limits** (`validateLimits`, in the `RequestEngine` constructor, which
  `obtainKey` builds too): `timeoutMs` 0..`MAX_TIMEOUT_MS`, `maxRetries`
  0..`MAX_RETRIES` (10), `maxRedirects` 0..`MAX_REDIRECTS` (10), `retryDelayMs`
  and `maxResponseBytes` any non-negative safe integer. A negative, fractional,
  `NaN` or infinite value used to switch the timeout or the size cap off, or
  retry without end. The CLI's `parseBoundedInt` uses the same
  `intInRangeProblem` and the exported constants.
- **Header values** (`assertHeaderValue`/`headerValueProblem`, in the
  `RequestEngine` constructor, so in `obtainKey` too): a `userAgent` or
  `defaultHeaders` value that is blank, holds a control character other than
  tab, or a character above U+00FF; a `defaultHeaders` name that is not an HTTP
  token. Only `undefined` selects `DEFAULT_USER_AGENT`, in the client and in
  `obtainKey` alike. The CLI's `parseHeaderValue` wraps `headerValueProblem`.
- **Base URL** (`validateBaseUrl`/`baseUrlProblem`, in the `RequestEngine`
  constructor, so in `obtainKey` too whenever `baseUrl` is given, on the raw value
  before the trailing-slash strip): a value that does not parse as an absolute
  URL, a scheme other than `http:`/`https:` (named only when the value spells
  `<scheme>://`: a scheme-less `user:password@host` parses with the user name as its
  scheme), a query or fragment (paths are appended to the base URL as a string), a
  backslash (WHATWG ends an http(s) host at one, text-based code reads on), surrounding
  whitespace, whitespace or a control character inside (`new URL()` would hide both), a
  scheme not followed by exactly `//` and the host (`http:host`, `http:///host`, which
  WHATWG repairs silently), a `%` in the user name or
  password that is not an escape (Node would fail to decode it at request time),
  and a path ending in `/api/v1`
  (the client adds it; the message suggests the value without it). No reason quotes a part
  of the value. The engine then requests the URL as WHATWG parses it (`URL#href`: host
  lower-cased, a default port dropped), the reading every check makes. All of these
  are a `DipValidationError` (a configuration error), not a `DipNetworkError`;
  that class stays for the default transport's per-hop checks. Only `undefined`
  selects `DEFAULT_BASE_URL`. The CLI's `parseBaseUrl` only wraps
  `baseUrlProblem`, so `--base-url` and `baseUrl` give the same reason.
- **API key** (`normaliseApiKey`/`apiKeyProblem`, in the `DipClient`
  constructor): the key is trimmed and a blank one means no key; a key with a
  control character, a character above U+00FF or whitespace inside (a tab or space from a
  paste: a key is one token, as the credentials file already required) is rejected.
  The CLI's `--api-key` parser (after its own blank-flag check) and the
  `DIP_API_KEY` path end up in the same rule, so all three send the same
  header or fail the same way (exit 2; a key from a file fails with exit 1).
- **Secrets in the CLI's output** (`redactionFor` and `withRedactedOutput` in
  `run.ts`): commander echoes a rejected value in its usage error and names an
  unknown command or option as typed, so `run()` wraps `deps.io` and builds the log
  first. The log replaces the secrets in each record's *message*, before the record
  is cut and escaped, and writes it to the raw stderr: the frame (time, level, topic)
  is never touched, and a secret with DEL, C1 or bidi characters is matched in its
  raw form. The userinfo of every
  URL argument (`credentialsIn`, which finds it whether the value parses or
  not, then `redactCredentials`) becomes `***@` on stdout and stderr. Only a URL
  with a scheme counts (a bare `a:b@c` is a file name, a search text or a
  User-Agent as often as a credential), except as the `--base-url` value; the value after the `=` of
a `key=value` argument (`--filter f.titel=https://user:pw@host`) counts as a value of its own, and a
  URL is found wherever it starts inside an argument (`urlsWithin`): padded (a filter value is
  sent trimmed), after a dash or inside a phrase (`f.titel=Klima https://…`). Each `://` is
  found with `indexOf` and its scheme by walking back, so the search stays linear in a long
  argument, and at most 64 URLs are read from one argument; the percent-encoded userinfo, as
  a request URL carries it, is replaced too. The
  `--api-key` value, the `DIP_API_KEY` value and any argument shaped like a DIP
  key (`looksLikeApiKey`), or whose value after the first `=` is (`--filter f.titel=<key>`),
  become `***` on stderr (`redactSecrets`). Not on stdout,
  where `obtain-key` prints the key. The forms a server echoes a userinfo back in
  are replaced too: the `Basic` value and the decoded `user:password` on stdout and
  stderr, the password alone (4 characters or more) on stderr only, since it may
  well occur in the data. A userinfo without a password (`https://TOKEN@host`,
  `https://TOKEN:@host`) is a token: its echoed forms are the Basic value of `TOKEN:`,
  `TOKEN:` and the token itself. `apps/cli/test/conformance-p1-cli-redaction.test.ts`
  is the shared check (ten passwords, seven URL shapes, every echo path, plus the
  key by flag, by environment and typed without its flag).
- **Secrets in the library's objects and errors.** The engine keeps the base URL
  and the default headers (with the API key) in real `#private` fields, so
  `console.log(client)`, `util.inspect` and `JSON.stringify` never show them. The
  base URL's userinfo (as typed and as WHATWG spells it in the request URL, raw and
  percent-decoded), the forms a server echoes it back in (the `Basic` value, in Latin-1 as the
  engine sends it and in UTF-8, the decoded `user:password`, the password alone from 4
  characters: `echoedCredentialForms`) and the key, each also percent-encoded, are scrubbed from
  error bodies and details, from transport error text and from the `cause` chain
  (`scrub`/`scrubCause`). A `detail` is scrubbed again once JSON-decoded, and
  `DipApiError.body` is the decoded JSON written again, scrubbed, when an escape (`\"`,
  `\u00e4`) hid a secret from the scrub of the body as sent (`scrubBody`; a body that doesn't
  parse stays as sent, one too deep to write again is ""). A value the client quotes from a 2xx
  answer (a member name of a refused shape, a number literal, the Content-Type) is scrubbed
  before it is cut (`RequestEngine.quoteServerValue`). `obtainKey` names a source URL without its userinfo, in
  its errors and in `ObtainedKey.sourceUrl`.
  `apps/cli/test/conformance-p2-library-redaction.test.ts` is the shared check.

  A base URL (`--base-url`, and the environment variable where the CLI reads one) is read as
  a URL however its scheme is typed (`typedUrlCredentials`): missing (`alice:pw@host`) or
  mistyped (`http//alice:pw@host`, the colon left out, whose userinfo is everything between the
  first slashes and the last `@`), so commander's echo of a refused one shows no password.

### Library / technical terms

**API client.** [`DipClient`](packages/client/src/client.ts) — the typed,
resource-grouped wrapper over the API. Usable as a library independently of the
CLI. Each resource is a generic **ResourceGroup** with `.list(params)` and
`.get(id)`.

**ListResult.** The cursor-paginated list envelope returned by `list`:
`{ numFound, documents, cursor? }` ([`types.ts`](packages/client/src/types.ts)).

**Document.** A single resource document, typed as a faithful raw `JsonObject`.

**Transport.** A single function `(HttpRequest) => Promise<HttpResponse>`
([`http.ts`](packages/client/src/http.ts)). The default uses Node's built-in
`http`/`https`; tests inject a mock. This is the only HTTP seam.

**Custom transports.** The engine holds the contract for every transport, not only
the built-in one. `timeoutMs` is enforced by the engine: the transport gets an
`AbortSignal` (`HttpRequest.signal`) that fires at the deadline, with the timeout
error as its reason, and the call rejects then whether the transport stops or not, so
a `fetch` transport can't hang a caller. The built-in transport stops with the signal's
reason; for a signal some other caller aborted (the MCP server's tool call: its
deadline, a cancellation) it says "Request aborted by its caller before it finished",
never a timeout it didn't have. `maxResponseBytes` is checked on the body any transport returns (the
built-in one aborts early). A body may be a Buffer, any `ArrayBuffer` view
(fetch's `Uint8Array`, from any realm), an `ArrayBuffer` or a string; headers may be
a plain record in any case, a `Headers` object or a `Map`. Whatever a transport
throws becomes a `DipNetworkError` naming the request (the original as `cause`): the
built-in transport's own errors and the engine's deadline and size cap too
(`GET <url> failed: Request timed out after 500ms`, `… failed: connect ECONNREFUSED …`,
`… failed: Response exceeded maxResponseBytes …`), and
a malformed response (no numeric status, no headers object, no body) is one too. A
reset reported as `ECONNRESET`/`EPIPE`/`ECONNABORTED` or undici's `UND_ERR_SOCKET`
anywhere in the `cause` chain (`isTransientNetworkError`) is retried for a GET like a
503. A redirect to anything but an `http:`/`https:` URL is never handed to the
transport; it surfaces as a `DipApiError` naming the target.

**Request engine.** [`RequestEngine`](packages/client/src/engine.ts) — builds URLs,
serialises queries, applies retry/backoff, follows redirects, decodes
JSON/raw responses and maps errors. Sits between the client's resource methods
and the transport. `obtainKey` uses one too: `getAbsolute(url)` reads the key
sources and `request()` with a per-request `Authorization` header verifies a
candidate, so both get the same timeout, size cap, retries and redirect policy
as every other request (`ObtainKeyOptions` takes the matching `EngineOptions`).

**Default headers.** The engine merges `defaultHeaders` into every request —
the seam that injects `Authorization: ApiKey <key>`. Names and values are
checked when the engine is built (see
[Library input validation](#library-input-validation)).

**Retry / backoff.** Transient `429` (rate limit) and `503` responses, and
reset connections (`isTransientNetworkError`), are retried automatically for a
GET, up to `--max-retries` (0–10). Each retry backs off linearly
(`retryDelayMs * attempt`; `retryDelayMs` 0..`MAX_RETRY_AFTER_MS`, default 200).
A `Retry-After` (`parseRetryAfter`: delay-seconds or an IMF-fixdate) can make a
wait longer, never shorter: `Retry-After: 0` or a past date still waits the
backoff, so retries never burst. One above `MAX_RETRY_AFTER_MS` (30 s) is not
retried — retrying sooner would only land inside the window — and the
`DipApiError` names the requested wait. When a reset ends the request, the `DipNetworkError`
names it and the retries spent (`GET <url> failed: socket hang up (after 2 retries)`), with
the transport's error as its `cause`.
`apps/cli/test/conformance-p6-retry-policy.test.ts` is the shared check (`OVER_CAP: "fail"`). `DipApiError`
exposes `isRetryable` (true for `429`/`503`).
Each retry is announced: the engine option `onRetry(event: RetryEvent)` (exported type:
`{ retry` (1-based), `maxRetries`, `delayMs`, `status?` (absent for a reset), `url` (userinfo
redacted) `}`) is called once per retry right before the sleep, never when there is none, and
a throw in it is swallowed. The CLI's `action()` sets it to log one `WARN` record of
`dip.http`, `HTTP 503 from <host>: retry 1 of 3 in 2 s` (`retryMessage`; host only, whole
seconds, ms under 1 s). Tests: `packages/client/test/engine.test.ts`, `apps/cli/test/retry-log.test.ts`.

**Cross-origin credential stripping.** The engine attaches the credentials per
hop and only to the base URL's origin; a redirect to a different scheme, host or
port drops them for the rest of the chain (see *Redirect safety*), so the key is
never forwarded to another host.

**maxResponseBytes.** A cap on the response body size in bytes (`0` =
unlimited; default 100 MiB), guarding against unbounded responses. The default transport joins
small chunks as they arrive (at most 1024 of them or 64 KiB unjoined), so the memory it holds
follows the bytes, not the number of chunks: two million one-byte chunks, far under the cap,
kept a Buffer each and exhausted a 256 MB heap.

**RawResponse.** The engine's raw-response shape: `{ data: Buffer,
contentType, status, url, credentialsDropped? }` — raw bytes, never lossily
decoded. `getJson` (and `obtainKey` for its source documents) decode them by the
charset the Content-Type names (`decodeBody`, UTF-8 when none; a BOM is dropped,
an unknown label is a `DipParseError`). Text that is not valid is never changed silently:
bytes invalid in the charset and a lone surrogate written as a JSON escape (`\ud800`, which `jq`
refuses) become U+FFFD, and `getJson` tells the engine option `onWarning` how many
(`GET <url>: 2 characters of the answer were not valid text (invalid bytes or a lone surrogate)
and replaced with U+FFFD.`); the CLI logs it as a `WARN` record of `dip.api`. One bad character
never sinks a whole answer. A body too large to become one string (512 MB and more, possible only
with `maxResponseBytes: 0` or `--max-response-bytes 0`) is a `DipParseError`, `GET <url>: the
answer is too large to read as text (N bytes; the longest string is 536870888 characters).`, not a
plain `Error` ("Unexpected error" in the CLI); an error status with such a body keeps its
`DipApiError`, without the body. A body with a number JSON.parse cannot carry
exactly — one out of a double's range (`1e400`, which printed as `null`), one past 2^53
that prints as a different number, in any form (`12345678901234567890`, which prints as
`12345678901234567000`, `12345678901234567890.0`, `9007199254740993e0`, `9007199254740992.5`),
a non-zero one too small for a double (`1e-400`, which became `0`), or a subnormal one (below
2.2250738585072014e-308, where a double has fewer digits) that does not print as written (`3e-324`,
which printed as `5e-324`; `5e-324` itself passes) — is a `DipParseError` too
(`GET <url>: the number … cannot be represented exactly.`), never a
changed value; below 2^53 a decimal fraction keeps a double's usual precision. Past 2^53 the
check compares the number as written with the number as printed (`String(value)`), not with
the double's exact binary value: a double a server printed in its shortest form (`1E23`,
`1.7976931348623157E308`) reads back as the same double, prints as the same number and passes.

**Query builder.** [`buildQueryString`](packages/client/src/query.ts) — a
dependency-free serialiser: omits `undefined`/`null`, repeats keys for arrays,
renders booleans as `true`/`false`, `Date`s as full ISO-8601 UTC instants (right
for `f.aktualisiert.*`; DIP rejects them for `f.datum.*`, so pass
`"YYYY-MM-DD"` strings there), and encodes spaces as
`%20` (not `+`).

**CliDeps / CliIO.** The dependency-injection seam for the CLI
([`io.ts`](apps/cli/src/cli/io.ts)): a client factory plus an I/O object
(`out`/`err`/`writeFile`/`outBinary`). Lets the whole CLI run in tests with a
mocked client and captured output — no subprocess.

**`help` command.** `run.ts` replaces commander's built-in `help [command]` on every
command with subcommands by its own `help [command...]` (in `configureTree`, so the
tree `buildProgram()` gives the website stays as commander builds it). It walks every
name: `dip help vorgang list` shows the `list` help (exit 0), and an unknown name is
parsed by the command it was meant for, so `dip help nope` and `dip vorgang help nope`
fail exactly like `dip nope` and `dip vorgang nope` (`error: unknown command 'nope'`,
suggestion and help included, redacted, exit 2). The built-in one read only the first
name and printed the root help with no word about the unknown one. A command
without subcommands is never run on the rest of the names: `dip help vorgang list nope` is an
unknown command `nope` and sends no request.

**Closed pipes.** The bin shim installs `handleOutputErrors()` before `run()`. A
reader that stops early (`| head`, `| jq` exiting on the first match) closes
stdout, and the next write fails with EPIPE (ENOTCONN when stdout is a socket, as
when a Node parent spawns the CLI with piped stdio on macOS): the process exits 0 at
once, quietly. Any other stdout write error is an ERROR record of `dip.output`
(`Could not write to stdout: …`, in the format argv asks for: `processLogger`) and exits
1. When stdout is a regular file (`> out.json`), `defaultIO.out` writes every byte itself
(`stdoutWriter`, a `writeSync` loop): Node's stream ignored a short count, so a file-size limit
or a full disk cut the output short with exit 0; now the failure (EFBIG, ENOSPC) is that ERROR
record with exit 1. On stderr an EPIPE or ENOTCONN is ignored, so a failed run keeps its exit code (`2>&1 | true`
no longer turns a usage error into 0). `apps/cli/test/conformance-p7-pipes-exit-codes.test.ts`
runs the built bin to check both.

**Error types.** [`errors.ts`](packages/client/src/errors.ts): `DipApiError` (non-2xx,
carries `status`/`detail`/`url`/`method`/`body`, with `isRetryable` for
`429`/`503`), `DipNetworkError` (transport failure/timeout; never an invalid
base URL, which is a `DipValidationError`), `DipParseError`
(bad JSON, or a 2xx body without the documented shape: `list()` requires a list
envelope — `numFound`, `documents` — and `get()` a document with an `id`, checked
by `listResultProblem`/`documentProblem`, so `null`, `[]`, a string or an error
object is never printed with exit 0; every such message names the request, `GET <url>: …`
with the base URL's userinfo as `***@`, as a network error does: `the answer is not valid JSON`
(plus the Content-Type when it isn't JSON), `empty response body`, `unexpected response shape:
…`, `unsupported response charset "…"`), `DipUsageError` (a usage error — no request made) and its subclass
`DipValidationError` (the library rejected an input before any request, see
[Library input validation](#library-input-validation)), all extending `DipError`.

## Testing

```bash
npm test          # builds, then runs `node --test` over each workspace's dist/test
npm run coverage  # the same tests in one run, with a coverage report
node --test apps/cli/dist/test/cli.test.js   # one file, after a build
```

The client's tests are in `packages/client/test/` (`query`, `http`, `engine`, `client`, `types`),
everything that drives the CLI is in `apps/cli/test/`.

- **`query.test.ts`** — query-string serialisation.
- **`http.test.ts`** — the default transport against a real loopback
  `http.createServer`.
- **`engine.test.ts`** — URL building, JSON decoding, error mapping, `429`/`503`
  retry, redirect following + `maxRedirects`, cross-origin credential stripping,
  network-error propagation, `maxResponseBytes=0` — mocked transport.
- **`client.test.ts`** — the `Authorization` header, per-resource paths, cursor
  and filter params — mocked transport.
- **`types.test.ts`** — a consumer file compiled with `exactOptionalPropertyTypes` against
  the built declarations (it starts `tsc`, so it gets 30 s).
- **`cli.test.ts`** — command parsing, `--api-key`/`--filter`/`--id`, and exit
  codes — mocked client.
- **`validate.test.ts`** — `assertValid`, `DipValidationError` and its exit code.
- **`log.test.ts`** — the record helpers of `apps/cli/src/cli/log.ts` on their own
  (`escapeForRecord`, `formatLogRecord`); the CLI-level checks are P23's.
- **`conformance-p*.test.ts`** — the checks shared across the `*-cli` repos (only
  each file's adapter block differs): P1/P2 redaction, P3 redirect credentials,
  P4/P19 configuration validation, P5 transport contract, P6 retry policy, P7 pipes
  and exit codes, P8/P9/P13 responses and errors, **P20** the plain-`http:` warning
  (`conformance-p20-cleartext-warning.test.ts`; its base-URL-variable case is
  skipped, dip has `--base-url` only), **P21** README links
  (`conformance-p21-readme-links.test.ts`: README ships to npmjs.com, so a relative
  link may only point at a file `package.json` `files` ships; the rest are absolute
  `https://github.com/maschinenlesbar-org/dip-bundestag-cli/blob/main/…` URLs),
  **P24** the input corpus (`conformance-p24-input-corpus.test.ts`: every text filter,
  `TEXT_FILTERS` on each resource that takes it, and every `get` id, through the CLI and the
  library: sent canonical or refused, never blank, a dot segment or with a `/`), **P25** the
  response corpus (a number a double can't carry exactly, or an empty body, is an error) and
  **P26** `-o` integrity (a missing directory refused before the request, `/dev/null` and a FIFO
  written in place, `--force` through a dangling link, a 255-byte name, a signal during the
  write leaving nothing behind, stdout cut short under `ulimit -f` an error; `ulimit -f` cuts the
  write: the old file stays, nothing half-written
  is left; an existing file is refused before any request; it starts the bin, 30 s). P24 and
  P25 use `kitParity`, dip's `parity` in the shape the shared bodies expect. **P27** big and odd
answers (`conformance-p27-big-and-odd-answers.test.ts`: a large flat answer and one full of DEL
characters print within a small heap, or past V8's longest string are one ERROR record of
`dip.output`; an answer in two million one-byte chunks is read within a small heap; a lone surrogate or invalid bytes are replaced with U+FFFD and a WARN; it starts the
bin, 30 s).
  **P28–P31** (security audit 2026-10-27, reference `create-cli-template`): **P28** hostile error
  answers (a number with a long run of zeros checked in linear time; server text cut before it
  is cleaned; a 16 MB error message one ERROR record and millions of lone surrogates repaired
  within a small heap, both in the bin, 30 s; the base URL's credentials scrubbed from decoded
  error text, from a member name of a refused 2xx shape and from a redirect's Location, whose
  302 loop ends at dip's redirect limit), **P29** base-URL credentials (a token userinfo
  scrubbed, a backslash and a repaired scheme refused, requests to the parsed host, linear
  stdout redaction; the glued-URL case is skipped: dip's stdout redaction matches argv's
  userinfo exactly and has no pattern pass), **P30** output links (`--force` follows no other
  user's link in a shared directory, EACCES isn't "exists", a stream checked on its descriptor;
  the adapter maps the kit's `state`/`write` onto dip's `outputState`/`writeFile`, and
  `written` is the list envelope dip writes for the answer),
  **P31** the release pipeline (read as text),
  **P33** the credentials file and the other sources of the key (which one a run sends; `config`
  never takes or repeats a value from argv; a refused file; no secret in a record or in `--help`;
  helpers, fake ones only). The API key is scrubbed by the same code; the
  client's `engine.test.ts` checks it for the escaped echo, a quoted member name and the
  Location.
- **Parity tests** use `parity()` from `apps/cli/test/helpers.ts`: one input goes through
  `run()` and through a library call on one recording mock transport, and the
  test asserts the same outcome (both reject with no request, or both send the
  identical request).

## Continuous integration

GitHub Actions workflows under `.github/workflows/`:

- **ci.yml** — type-check, build and test on Node 22/24/26 for every push and PR; then pack each
  published app (the CLI and the MCP server), check the pack left nothing behind, install it
  globally with the registry out of reach and run its bins; its `interop` job runs the MCP server
  against the official client.
- **images.yml** — builds, smoke-tests and scans both container images on every push and weekly
  (see [Container image](#container-image)).
- **release.yml** — on a `v*` tag (made by `npm run bump`), three jobs, so no third-party code
  shares a job with the tarball or the write token: `pack` (contents: read) verifies the tag
  matches `apps/cli/package.json`, writes the changelog, tests, runs
  `npm pack --workspace apps/cli` and records the sha256 of the tarball and the notes as job
  outputs; `sbom` (contents: read) writes the two CycloneDX SBOMs (scoped to the `apps/cli`
  workspace) with the tool locked in `tools/sbom/` (`npm ci --ignore-scripts --prefix
  tools/sbom`, never `npx`); `release`, the only job with `contents: write`, checks the
  downloaded files against those digests and runs nothing but `gh release create`. To update
  the SBOM tool, change its version in `tools/sbom/package.json` and run
  `npm install --package-lock-only --ignore-scripts` there; don't chain that install into an
  npm script (the `tools/docs` rule).
  The release also carries both apps' tarballs, both image archives, their SBOMs, `SHA256SUMS`
  and signed provenance (P32 checks the image pipeline).
- **publish.yml** — manual dispatch from the release tag (`gh workflow run publish.yml --ref vX.Y.Z`; the version is the tag's): publishes the release's own files, each checked first
  against the immutable release and the provenance `release.yml` signed: both tarballs to npm via
  OIDC **Trusted Publishing** (no stored `NPM_TOKEN`) with provenance, and both images to ghcr.io.
- **docs.yml** — build the project website (`site/`, English and German) with the TypeDoc API docs
  under `/api/`, and deploy both to GitHub Pages on each `v*`
  tag.
  TypeDoc runs from the isolated, lockfile-pinned `tools/docs/` toolchain because it
  needs the TypeScript 6 compiler API, which TypeScript 7 no longer ships; locally,
  run `npm ci --prefix tools/docs` once before `npm run docs`.

## MCP server (apps/mcp)

`apps/mcp` is the second published app, `@maschinenlesbar.org/dip-bundestag-mcp` (bin `dip-mcp`),
released in lockstep with the CLI: `npm run bump` bumps every published app under `apps/`
together, one version, one tag. Its npm README is the root `MCP.md` (prepack packs `<APP>.md` for
an app that has one).

**The API key.** The kit's credentials hook (`apps/mcp/src/mcp/credentials.ts`) asks `api.ts`'s
`findCredentials` once, at the first tool call that needs the client, and builds the client with
what it returns. `findCredentials` takes the key as the CLI does, through the client's
`resolveCredentials` (`DIP_API_KEY` or its `_FILE`, a systemd credential, and, only when the server
runs from its bin, never in a test, the credentials file; a value that cannot be used is an error
naming its source, never skipped), else the published key through the
client's `obtainKey` **with its verification** (as `dip obtain-key`: the help document, then the
README it falls back to, each candidate tried against `GET /api/v1/vorgang` until DIP accepts one),
over the server's limited transport and inside the call's deadline; a failure there says how to set
the key instead (the CLI's `--no-verify` hint is taken out). A lookup that fails is tried again at
the next call. Not at start: the handshake, the tool list, the image's smoke test and the tests that
start the bin need neither the network nor a credentials file. One INFO record of `dip-mcp.config`
names the source, never the key; every form of the key is a secret from then on, replaced with `***`
in every record the server logs (`redactingLog`), every result (`Secrets.redactAll`) and every error
message (`Secrets` in the kit's `credentials.ts`: a value under 16 characters only as a whole
occurrence, not inside a run of letters and digits of any script, as the client's `redactSecrets`
does; a longer one wherever it stands). The server has no option for the key (argv shows in `ps`),
and HTTP needs no authentication for the public key. A 401 is a tool error that says what to do for the key's source
(`keyHint` in `tools.ts`; the client api.ts builds carries `keySource`, which `findCredentials`
sets): an obtained key was renewed by the Bundestag (a restart obtains the current one), a key from
DIP_API_KEY, a mounted file or the credentials file must be replaced or removed; the server does
not obtain a new key by itself while it runs (a restart does). The verification always asks DIP's
own host, also under `--base-url` (the credential context carries no base URL).

| Module | Role |
|---|---|
| `packages/client/src/operations.ts` | The skills' use cases as library functions, with their traps built in. `trackProcedure`: a Vorgang by id or whole words of its title (one is tracked, several `ambiguous`, laws first, then newest; a note when only questions match: the popular name is often not in the title), its positions read with `f.vorgang` page after page with the same filter (`collect`: a document already read is not taken twice, and a page of only such documents, DIP repeating itself under a new cursor, ends the reading as incomplete), sorted oldest first; each decision classified by `decisionKind` (vote only for an adoption or rejection in the 2./3. Beratung or of the mediation committee's proposal; bundesrat for the Bundesrat's decision in its 2. Durchgang or a later sitting; referral, procedural, opinion, bundesrat, resolution, other); `votes`, the lead committees per chamber (both of every step, also when `offset` pages through a long timeline; the tool's timeline is its paged list, so the size cap cuts it first and says `nextOffset`), `enacted` only from `verkuendung`/`inkrafttreten`; the abstract without HTML (`plainText`). `profileMember`: by id, or by name (the surname sent as `f.person`, every page of it up to `maxPages`, the people holding every given word kept, an empty answer after a partial read saying how many were compared, academic titles and "Last, First" handled; a name `f.person` misses looked for in the term's whole list), the top-level state, `person_roles` as earlier roles (a ministry, no role title), a note when a non-MdB has no Fraktion, the activities of a term on request. `readDocument`: by id (text endpoint at once), number or title (metadata endpoint first, never a list of the `-text` endpoint; several `ambiguous`, newest first), the text in verbatim passages of at most 1500 characters cut at line ends (`splitPassages`), `find` across line breaks and line-end hyphenation (a passage is selected where an occurrence starts, a phrase across its end included, never for one that only opens the next passage), the citation (`BT-Drs.`, `BT-PlPr.`, `BR-…`), a note to read the PDF when no text is extracted, the whole-sitting note for a Plenarprotokoll. `listRecords`/`getRecord`: the six metadata resources, filters checked against `LIST_FILTERS`, `f.aktualisiert.*` sent as date and time and `f.datum.*` as a date, read in pages of 100 behind an offset (at most `maxPages`), a 404 as `empty`. Public API of both packages. |
| `packages/log` | The log records (text/jsonl), shared by both apps; `createLogger({ program })`. |
| `src/mcp/tools.ts` | This repo's: the five tools (flat input schemas with limits, no root combinators; one object output schema each; descriptions under 2000 characters; `source` a path, or made from the arguments, the API base and the tool's answer), the instructions, the licence (the Bundestag's "Nutzungsbedingungen für DIP" in short with the link), the hints the server's messages give, `withKeyHint`. `readDocument` pages its passages and `searchRecords` its records (offset, limit, `nextOffset`). |
| `src/mcp/api.ts` | This repo's: how the kit reaches the client (`DipClient` as `Client`, `DipError` as `ClientError`, `DipNetworkError` as `NetworkError`, `apiBase` with `/api/v1`) and `findCredentials` (the key, above). This client is built without a key, so it exports no `CHECK_CLIENT_OPTIONS`: `config.ts` builds one at start to check `--base-url` and `--user-agent`, so a value the client's constructor refuses is a usage error (exit 2), never a crash. |
| `src/mcp/credentials.ts`, `auth.ts` | The kit's credentials hook: `findCredentials` read from `api.ts` when it exports one, `Secrets` (the values never shown), `redactingLog`; the HTTP bearer token of `--auth-token-file` (read once at start: no link, owned by the server's user, mode 600, one token of at least 32 characters, a regular file opened non-blocking, so a FIFO is refused at once instead of blocking the start). |
| `src/mcp/server.ts` | The McpServer factory (the client built at the first call once the credentials are found), the tool types, `callTool`: deadline (`--call-timeout`, after which a tool has a moment to answer with the part it has read) plus the client's cancellation, cleaned (a text over 2000 characters cut with a mark and `truncated`; a tool that passes long text on purpose allows more with `maxFieldLength`), redacted and fitted answers, `source` naming another origin a redirect fetched the answer from (the limiter notes each hop of the client, which follows redirects), failures as `isError` results (an upstream answer over the 16 MiB read limit says that narrower options don't help, not the result cap's `SIZE_HINT`). |
| `src/mcp/result.ts` | `cleanStrings` (control, bidi, zero-width, tag and other invisible characters dropped in values and keys, an emoji's joiners kept; strings cut at 2000 characters, hence the passages), `fitResult` (answers fitted under `--max-result-chars`: the page's entries dropped first, then long texts cut further, then other lists' entries, which `reason` names; `nextOffset` only for a page that lost entries; a list keeps its first entry, `notes` stay whole, and so do the lists or objects a tool names in `keepWhole` (a snapshot or a dictionary, of which a part would be wrong data; not the page); a tool error when that is not enough, naming the kept ones). |
| `src/mcp/limiter.ts` | One per process around the upstream transport: 2 in flight, 120 a minute, a pause of at most 30 s on 429 for the origin that sent it, a bounded queue; a request they would hold past its deadline refused at once. DIP documents no request limit; its terms say overloading can get a key blocked. |
| `src/mcp/http.ts` | node:http adapter for the SDK's `createMcpHandler`: POST /mcp, /healthz, Host and Origin checks (the SDK does neither) and CORS for an allowed origin, 1 MiB body, 8 requests at once, timeouts. |
| `src/mcp/stdio.ts` | stdio that answers the requests it has read when stdin ends, and a line that isn't JSON-RPC with an error (-32700, -32600) and a WARN record. |
| `src/mcp/config.ts`, `run.ts`, `index.ts` | Options (`node:util` parseArgs), argv -> exit code, the bin (console into log records, SIGINT/SIGTERM, stdin's end; the environment and the credentials file for the key, from here only). |

The protocol is the SDK's: `@modelcontextprotocol/server` 2.5.0, bundled with its core, zod and `@opentelemetry/api` (telemetry stays off)
(prepack). It serves the 2026-07-28 revision and the 2025 handshake (2025-11-25, 2025-06-18)
statelessly, on stdio (`serveStdio`) and HTTP. The SDK bundles AJV 8.18 into its own code to
validate tool arguments against the input schemas; an SBOM doesn't list that copy.

**The kit.** Everything in `apps/mcp` but `tools.ts`, `api.ts`, `test/helpers.ts`,
`test/tools.test.ts` and the conformance tests' adapter blocks, plus `packages/log`,
`apps/cli/src/cli/limits.ts`, `tools/image/` (but `smoke.json`), `tools/interop/` (but
`interop.json`), `tools/bump.mjs`, `tools/pack/` and the workflows `ci.yml`, `images.yml`,
`release.yml` and `publish.yml`, is the kit of `create-cli-template` (in the api-cli workspace),
the same in every repository with an MCP server: a fix lands there first and comes here with
`npm run sync-kit -- ../dip-bundestag-cli` (run in create-cli-template; `--check` lists the drift).

Tests (`apps/mcp/test`) run in-process over the SDK's InMemoryTransport with raw JSON-RPC (the
kit's `harness.ts`, which gives every server `helpers.ts`'s `TEST_ENV`, a test key, unless a test
passes its own environment: no test reads a credentials file or obtains a key over the network).
The rules every server follows are the shared conformance tests `conformance-m1-…` to
`conformance-m12-…`, each with an adapter block naming this repo's calls and mock answers (M12:
the HTTP bearer token of `--auth-token-file`, `auth.ts`, optional here: the key is public, so
`api.ts` doesn't export `HTTP_NEEDS_AUTH_TOKEN`); M11
covers the key: nothing looked up before the first call, the environment's key sent with one
INFO record, the key never in a record, a result or an error even when the upstream echoes it,
the published key obtained once (from a document shaped like DIP's help document, a value in DIP's
key format, verified against a list answer) and tried again after a failure. `tools.test.ts` holds
this server's own, among them that a published candidate DIP refuses (401) is never used. The mock
(`dipApi` in `helpers.ts`) answers DIP's paths with the client's `test/recorded.ts`: Vorgang 298723
(the Gebäudeenergiegesetz) and its 25 positions, the title search "Heizungsgesetz" in WP 20 (8
procedures, one law), Baerbock (search and record), the 9 people named Schmidt in WP 21 (Jan
Wenzel Schmidt twice), Baerbock's activities in WP 21, Drucksache 20/6875 (metadata, and its text
cut to 12000 characters), Plenarprotokoll 20/120 and the 33 papers titled Klimaschutz in WP 21,
recorded on 2026-11-20; the operation tests (`packages/client/test/operations.test.ts`) add the
traps' variants (paging with the filter on every cursor and the page limit, only questions
matching, names in other orders and with titles, a name found only in the term's list, a minister
without Fraktion, `find` across line-end hyphenation, a document without text, the date filters'
forms, unknown filters). `tools/interop/` checks the built server against the official client
2.5.0 (stdio and HTTP; legacy, auto and pinned 2026-07-28) in ci.yml's `interop` job, with its own
lockfile; `interop.json` gives both servers a test key (`env`) and answers Vorgang 298723 with its
positions, person 1502 and Drucksache 20/6875.

## Container image

`tools/image/` builds both apps' images (Dockerfile targets `cli` and `mcp`) from their release
tarballs (`npm pack` output), never from source: `ADD` unpacks it onto distroless Node 24 (Debian
13, `nonroot`, uid 65532), so the image holds exactly the files npm users get. The base,
BuildKit, the test registry, skopeo (local runs only), syft and grype are pinned in `pins.json`;
bump them in the deps round. A Node or Debian security fix reaches the image only through a new
base digest, so it means a patch release.

| Script | What it does |
|---|---|
| `build.mjs` | Multi-arch OCI archive (amd64, arm64), reproducible: no provenance or SBOM attestation, timestamps from `SOURCE_DATE_EPOCH` (default: the HEAD commit's time). Two builds give the same index digest; compare index digests, not files. |
| `push.mjs` | Copies the archive to a registry with skopeo (`--all --preserve-digests`) and checks the digest the registry serves. Used for the local test registry and for ghcr.io. |
| `smoke.mjs` | First checks the image as it ships: its configured user, and the process's uid and gid without `--user`, must be 65532 (the Dockerfile's own `USER 65532:65532`, which holds even on a base without that user). Then runs it read-only, without capabilities, as an arbitrary uid: `--version`, `--help`, a network error (exit 1, one ERROR record), one request to a mock upstream (`smoke.json`: `person get 1502` against the recorded answer; the mock asks for no key, so none is sent), and `docker stop`, which must end a waiting call with 143 in under 5 s. The MCP image's checks make no tool call, so the server looks up no key. |
| `sbom.mjs` | One CycloneDX SBOM per platform with syft, and with `--gate true` grype over them: a fixable high or critical finding fails. Accepted findings go into `.grype.yaml` with a reason. CI only. |

Locally (colima; the scripts never read your docker config, so no credential helper is asked;
on macOS port 5000 is often taken by the AirPlay receiver, hence 5055):

```bash
export DOCKER_HOST=unix://$HOME/.colima/default/docker.sock
npm pack --workspace apps/cli --pack-destination dist-artifacts
node tools/image/build.mjs --app cli --tarball dist-artifacts/<tarball>.tgz --out dist-artifacts/cli.oci.tar
docker run -d -p 127.0.0.1:5055:5000 <registry pin from pins.json>
node tools/image/push.mjs --archive dist-artifacts/cli.oci.tar --to 127.0.0.1:5055/dip-bundestag-cli:dev
node tools/image/smoke.mjs --app cli --image 127.0.0.1:5055/dip-bundestag-cli@<index digest>
```

In CI: `images.yml` does all of it on every push and weekly, with the arm64 image smoke-tested on
an arm64 runner and the vulnerability gate. In `release.yml` the job `image` builds from the
checked tarball and records the archive's digest, `image-sbom` makes the SBOMs (no gate: the
scanner's database changes daily), `attest` signs build provenance for the tarball, the archive
and the image index, and the release attaches the archive, the image SBOMs and `SHA256SUMS`.

## Website

The project website — <https://maschinenlesbar.org/dip-bundestag-cli/> in English and
<https://maschinenlesbar.org/dip-bundestag-cli/de/> in German — is built from `site/`
with [Jekyll](https://jekyllrb.com/), [banira](https://sebs.github.io/banira/) web components
and [Fylgja](https://fylgja.dev/) CSS, and deployed by `docs.yml` together with the TypeDoc API
reference under `/api/`. Its content comes from this repository: the README intro and quick
start, the command tree of the built CLI (`site/scripts/cli-reference.mjs`), `Usage.md`,
`GLOSSARY.md` and its German version `GLOSSARY.de.md`, the skills, and the skill examples in
`EXAMPLE.md` and `EXAMPLE.de.md`. The only repo-specific files are `site/_config.yml` (which
also says where the published manifest and the built program are: `manifest:
apps/cli/package.json`, `program: apps/cli/dist/src/cli/program.js`) and
`site/_data/project.yml` (the German intro and the access requirements); the rest of `site/` is
identical in every maschinenlesbar.org CLI. Its originals are in `kit/` of the organisation
website's repository (`maschinenlesbar-org.github.io`): change them there and copy them into
every CLI with `node kit/sync.mjs`. `site/kit.json` holds the kit's version and the
checksums; the site build stops if a shared file was edited here. When the README intro
changes, update the German intro in `site/_data/project.yml`.

The build also writes `sitemap.xml`: every page in both languages, and `/api/`. Crawlers
find it through `robots.txt` at the root of maschinenlesbar.org, which only the
organisation website can serve; its `site/_data/sites.yml` lists every site's sitemap, so a
new CLI gets a line there.

Every page carries a description and Open Graph tags for link previews, and the home
pages schema.org JSON-LD (`SoftwareApplication`); the preview image and the icons are the
organisation website's. `site/404.html` is this site's not-found page, in both languages.

```bash
npm run build                        # the CLI, for the command reference
cd site && npm ci && bundle install  # once (Node >= 22.12, Ruby 3.4, Bundler)
npm run serve                        # http://127.0.0.1:4000/dip-bundestag-cli/
```

## License

Licensed under **[AGPL-3.0-or-later](LICENSE)** —
see **[LICENSING.md](LICENSING.md)**. This project does **not** accept external
code contributions; see **[CONTRIBUTING.md](CONTRIBUTING.md)**.

## The log on stderr

Every diagnostic line on stderr is a log record (`apps/cli/src/cli/log.ts`): a timestamp, a level
(`ERROR`, `WARN`, `INFO`) and a topic, `dip.<area>`. `--log-format text` (the default)
writes it log4j style, `<ISO 8601 UTC> <LEVEL padded to 5> [<topic>] <message>`;
`--log-format jsonl` writes one JSON object per line with exactly `ts`, `level`, `topic`
and `msg`. A record is always one line: `formatLogRecord` runs `escapeForRecord` over
the message (text) or the whole JSON object (jsonl), which writes CR and LF as `\r`/`\n`,
every other C0 control but TAB, DEL and C1 as `\u00XX`, and U+2028, U+2029 and the bidi
controls as `\uXXXX`, so no text that reaches a record, by whatever path, can split it,
forge another one or steer the terminal. Before that a lone surrogate (half a
character, which jq rejects, stopping the whole stream) becomes U+FFFD (`toWellFormed`),
and a message longer than `MAX_RECORD_MESSAGE` (4000 characters, exported) is cut at a
code point and ends in `… (N more characters)`. The areas are `cli` (usage errors, commander's messages, unexpected errors),
`api` (the API's answers: an error status, and a malformed answer, a `DipParseError`:
bad JSON, the wrong shape, an empty body), `http` (the connection, the cleartext warning), `config`,
`obtain-key` and `output` (the `-o` file written, or any failure to write it: an
`OutputError`, an answer nested too deeply or too large to print, which names that cause and
suggests `--compact` only when the compact form of that answer prints, and a stdout write error). A `-o` target refused before any request
(`checkOutputTarget` in `action()`: an existing path without `--force`, a dangling link
included, a directory, `--force` without `-o`, a file whose directory is missing or not
writable or whose links loop, `outputParentProblem`; a path that can't be inspected, EACCES,
which `outputPathState` throws instead of calling it existing) is a usage error of `cli`, exit 2; the write
checks again, so a file that appears during the request is an `OutputError`. `defaultIO.writeFile`
writes a stream (a character device, a FIFO, a socket, `/dev/stdout`, `/dev/fd/N`) in place, with
no claim, no temporary file and no `--force` needed. The descriptor decides, not the name: the
path is opened without O_CREAT and `fstat`ed, and one that is no stream by then (a link switched
to a regular file) is written as a file, so without `--force` it is refused; a file atomically (an exclusive claim of the
name without `--force`, a temporary file within NAME_MAX renamed over it), and from the first
file write on SIGINT, SIGTERM and SIGHUP remove the claim and the temporary file and exit 130,
143 or 129. `--force` through a link writes the file it names, created if the link dangles. A
link is followed only when the caller or its directory's owner made it, or only the directory's
owner can write there (neither sticky nor writable by others): Linux's fs.protected_symlinks
rule, at every hop, because the CLI reads the links itself and the kernel never applies its own
check (`linkTarget`). The owners come through `LinkOwners` (`nodeFilesFor(owners)`, which gives
`CliIO`'s `outputState`, `outputParentProblem` and `writeFile`; `nodeFiles` is the process's own
user and backs `defaultIO`), so a test can be another user without root. Code logs through `logOf(deps)` and never writes diagnostics
with `io.err` directly. `run()` builds the logger from argv before commander parses it
(`logFormatFromArgv`, used only for the records of a parse error; a `preAction` hook then
sets the format commander parsed, so `--user-agent --log-format=jsonl` logs text),
so commander's own usage errors are records too: its `error: …` an ERROR of `cli` (a
`(Did you mean …?)` line joined to it), the help it shows after one an INFO record per
line, and a command group run without its subcommand an ERROR "missing command:
`dip vorgang <subcommand>`" before that help, so every failed run has an ERROR record
(`writeCommanderErr`). The log is built with the run's redaction
(`withRedactedOutput`), which replaces a secret in the message only, before it is
escaped: the frame is never touched, and a secret is kept out of the log in either format. Node's own process warnings (`NODE_TLS_REJECT_UNAUTHORIZED=0`) are WARN records of
`dip.cli` too: the bin shim installs `installWarningLog`, which removes Node's default
`warning` listener and logs `(node) <name>: <message>` through `processLogger(argv)`.
In `defaultDeps` a record waits for stdout (`stderrAfterStdout`): it is held while stdout
has a backlog and written, in order, once it is gone, so with `2>&1 |` and a slow reader
it never lands inside the data. `CliDeps.now` makes the timestamps
testable. stdout carries data only. Conformance test P23 checks all of this, and its
body is shared across the *-cli repos.

