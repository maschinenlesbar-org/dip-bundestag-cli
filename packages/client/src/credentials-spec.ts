// What credentials.ts (the kit) needs to know about this API: its credentials, their variables and
// flags, and the names messages use. Per repository.

import { apiKeyProblem } from "./client.js";
import type { CredentialSpec } from "./credentials.js";

export { DipError as ClientError, DipUsageError as UsageError } from "./errors.js";

/** The CLI's command, as messages name it (`dip config set …`), in the MCP server too. */
export const PROGRAM = "dip";

/** The directory of the credentials file, below $XDG_CONFIG_HOME or ~/.config. */
export const CONFIG_DIR_NAME = "dip-bundestag";

/** What the credentials are, in the middle of a sentence. */
export const SUBJECT = "the DIP API key";

/** An example of piping a value into `config set`, for its help. */
export const PIPE_EXAMPLE = "dip obtain-key | dip config set api-key";

/** `--api-key` takes the key itself: DIP publishes one for everybody (`dip obtain-key`). */
export const CREDENTIALS: readonly CredentialSpec[] = [
  { name: "api-key", env: "DIP_API_KEY", flag: "--api-key", argv: "value", kind: "key", problem: apiKeyProblem },
];
