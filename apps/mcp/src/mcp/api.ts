// How the MCP server reaches this repository's client. The server's generic files (server.ts,
// limiter.ts, config.ts, run.ts, result.ts, credentials.ts: the kit, the same in every
// repository) import the client only through this file, under the names below; the names on the
// right are this client's. Per repository, like tools.ts: a client whose names or functions differ
// adapts here.
//
// DIP needs an API key (`Authorization: ApiKey …`). No key is bundled: `findCredentials` (the
// kit's hook, credentials.ts) takes it, at the first tool call, from DIP_API_KEY (or the file
// DIP_API_KEY_FILE names), else $CREDENTIALS_DIRECTORY, else the credentials file `dip config set
// api-key` writes, else obtains the Bundestag's published public key and verifies it against the live API before using it, as `dip obtain-key` does (the
// machine-readable source has lagged behind the current key). Never from argv.

import { CredentialStore, resolveCredentials } from "@maschinenlesbar.org/dip-bundestag-client/internal/credentials";
import { API_PATH, DEFAULT_BASE_URL } from "@maschinenlesbar.org/dip-bundestag-client/internal/engine";
import { API_KEY_ENV_VAR, HELP_PAGE_URL, KEY_CONTACT, obtainKey } from "@maschinenlesbar.org/dip-bundestag-client/internal/obtain-key";
import { DipError } from "@maschinenlesbar.org/dip-bundestag-client/internal/errors";
import { DipClient, type DipClientOptions } from "@maschinenlesbar.org/dip-bundestag-client";
import type { CredentialContext, FoundCredentials } from "./credentials.js";

/** Where the server's API key came from: DIP_API_KEY, a file mounted for it (DIP_API_KEY_FILE, systemd), the credentials file, or obtained from DIP's published source. */
export type KeySource = "env" | "mounted" | "file" | "obtained";

/**
 * The client the server builds, knowing where its key came from (`keySource`, set by
 * findCredentials through the client options), so that a refused key's hint (tools.ts) names the
 * fix that works for that source.
 */
export class Client extends DipClient {
  readonly keySource: KeySource | undefined;
  constructor(options: DipClientOptions & { keySource?: KeySource } = {}) {
    const { keySource, ...rest } = options ?? {};
    super(rest);
    this.keySource = keySource;
  }
}

export {
  DipError as ClientError,
  DipNetworkError as NetworkError,
  baseUrlProblem,
  DEFAULT_BASE_URL,
  MAX_TIMEOUT_MS,
  nodeHttpTransport,
  type HttpRequest,
  type HttpResponse,
  type Transport,
} from "@maschinenlesbar.org/dip-bundestag-client";
export { sizeLimitMessage } from "@maschinenlesbar.org/dip-bundestag-client/internal/http";
export { cutText, toWellFormed } from "@maschinenlesbar.org/dip-bundestag-client/internal/errors";

/** The API's base URL as a result's `source` starts with it (`--base-url`, else the default, and `/api/v1`). */
export function apiBase(baseUrl: string | undefined): string {
  return `${(baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "")}${API_PATH}`;
}

/**
 * The API key: DIP_API_KEY from the server's environment (what an MCP client's config sets) or the
 * file DIP_API_KEY_FILE names, else $CREDENTIALS_DIRECTORY (systemd), else the credentials file
 * (`dip config set api-key`; only when the server runs from its bin), else the public key the
 * Bundestag publishes, obtained and verified against the live API. A key that cannot be used is an
 * error naming its source and the fix: never silently skipped. A key that can't be obtained says
 * how to give one. Every form of the key is a secret of the server from here on.
 */
export async function findCredentials(context: CredentialContext): Promise<FoundCredentials> {
  const secrets: string[] = [];
  const given = await resolveCredentials({
    env: context.env,
    store: context.credentialsFile ? CredentialStore.fromEnv(context.env) : undefined,
    onSecret: (value) => secrets.push(value),
    // The server's stderr is its log, and nobody could answer a prompt there.
    helper: { stderr: "ignore" },
  });
  if (given !== undefined) {
    const { kind, where } = given.places["api-key"]!;
    const keySource: KeySource = given.origin === "file" ? "file" : kind === "env" ? "env" : "mounted";
    return { clientOptions: { apiKey: given.values["api-key"], keySource }, secrets, source: `the API key from ${where}` };
  }
  try {
    // Verified (the default): a candidate the live API refuses is never used.
    const obtained = await obtainKey({
      transport: context.transport,
      timeoutMs: context.timeoutMs,
      userAgent: context.userAgent,
      maxResponseBytes: context.maxResponseBytes,
    });
    return {
      clientOptions: { apiKey: obtained.key, keySource: "obtained" },
      secrets: [obtained.key],
      source: `the public API key obtained from ${obtained.sourceUrl} and verified against the API (${API_KEY_ENV_VAR} is not set${context.credentialsFile ? " and no key is stored" : ""})`,
    };
  } catch (err) {
    if (err instanceof DipError) {
      // The CLI's own way out (--no-verify) is no option of the server.
      err.message =
        `${err.message.replace(/ Re-run with --no-verify to print it unchecked, or see \S+\.$/, "")} ` +
        `The server could not obtain a working public API key; it tries again at the next call. Or set ${API_KEY_ENV_VAR} in the server's environment ` +
        `(\`dip obtain-key\` prints the current key; it is published at ${HELP_PAGE_URL}, a personal one is available from ${KEY_CONTACT}) and restart it.`;
    }
    throw err;
  }
}
