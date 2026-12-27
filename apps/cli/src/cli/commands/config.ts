// `config` — the credentials kept in a file of their own (the kit, the same in every repository
// whose API needs credentials). A value goes in through a prompt without echo or through stdin,
// never as an argument, so it reaches neither shell history nor `ps`; it comes out masked unless
// asked for in full. Instead of a value, a command that prints it can be stored (`--helper`).

import type { Command } from "commander";
import {
  CONFIG_DIR_NAME,
  CREDENTIALS,
  CredentialsError,
  maskCredential,
  PIPE_EXAMPLE,
  PROGRAM,
  runHelper,
  storeCredential,
  storeOf,
  SUBJECT,
  UsageError,
  type StoredCredential,
} from "../credentials.js";
import { logOf, type CliDeps } from "../io.js";

const NAMES = CREDENTIALS.map((spec) => spec.name).join(", ");

/** Why no value is taken from the command line, for every way of trying. */
const NEVER_FROM_ARGV = `${PROGRAM} config set takes the name only: the value is read from a prompt or from stdin, never from the command line`;
const IN_HISTORY = "The one given is now in your shell history; if it is a secret, replace it there.";

/**
 * The credential name a config command was given, checked in the action rather than by a commander
 * argument parser: commander repeats a rejected argument (`argument 'abcSECRET…' is invalid`) and
 * every surplus one (`too many arguments … got 2: …`), and a secret typed in place of the name would
 * end up in the log. The usage errors here name the valid names, never what was typed.
 */
function credentialNameArg(command: Command): string {
  const [name, ...rest] = command.args;
  if (rest.length > 0) throw new UsageError(`${PROGRAM} config ${command.name()} takes one name: ${NAMES}.`);
  if (name === undefined || !CREDENTIALS.some((spec) => spec.name === name)) {
    throw new UsageError(`Not a credential name this program knows: expected ${NAMES}.`);
  }
  return name;
}

/** What `config get` and `config list` show of an entry: never a secret, and no helper is run for it. */
function shown(name: string, entry: StoredCredential): string {
  return entry.helper === undefined ? maskCredential(entry.value, name) : `helper: ${entry.helper}`;
}

export function registerConfigCommands(program: Command, deps: CliDeps): void {
  const config = program
    .command("config")
    .description(
      `${SUBJECT}, kept in a credentials file of its own: $XDG_CONFIG_HOME/${CONFIG_DIR_NAME}/credentials, ` +
        `else ~/.config/${CONFIG_DIR_NAME}/credentials (${NAMES}); used when neither the command line nor the environment gives any credential`,
    )
    // `config get --reveal -o key.txt` used to print the key on the terminal and write no
    // file. A secret written to a file is a job for `> file` and the user's own umask.
    .hook("preAction", (_config, command) => {
      const { output } = command.optsWithGlobals<{ output?: string }>();
      if (output !== undefined && output !== "-") {
        throw new UsageError(`${PROGRAM} config prints to stdout only: --output is refused; redirect stdout instead.`);
      }
    });

  // On every subcommand: commander's own "too many arguments" and "unknown option" errors repeat
  // what was typed (`--value=…`), here perhaps the secret. It lands in command.args and is refused
  // by the actions, which never repeat it.
  const add = (name: string): Command => config.command(name).allowExcessArguments(true).allowUnknownOption(true);

  add("set")
    .description(`store a credential: typed at a prompt without echo, or piped in (${PIPE_EXAMPLE}) — never given as an argument`)
    .argument("<name>", NAMES)
    .option(
      "--helper <command>",
      "store a command that prints the credential instead of the credential itself (its first line is used; it runs through /bin/sh each time the credential is needed), e.g. 'pass show <entry>'",
    )
    .action(async (_name: string, options: { helper?: string }, command: Command) => {
      if (command.args.length > 1) throw new UsageError(`${NEVER_FROM_ARGV}. ${IN_HISTORY}`);
      // The global flags are not read here either: a user who knows `--password` will try
      // `config set password --password SECRET`, which used to store stdin without a word.
      for (const option of program.options) {
        const spec = CREDENTIALS.find(({ flag }) => option.long === flag || option.long === `${flag}-stdin`);
        if (spec === undefined || command.getOptionValueSourceWithGlobals(option.attributeName()) !== "cli") continue;
        if (option.long === spec.flag) throw new UsageError(`${NEVER_FROM_ARGV}, and ${option.long} is not read here. ${IN_HISTORY}`);
        throw new UsageError(`${PROGRAM} config set reads the value from stdin already; leave ${option.long} out.`);
      }
      const name = credentialNameArg(command);
      if (options.helper !== undefined) {
        const store = storeOf(deps);
        store.setHelper(name, options.helper);
        logOf(deps).info("config", `Stored a helper for ${name} in ${store.path}: \`${options.helper}\` runs each time the ${name} is needed.`);
        return;
      }
      if (deps.io.readSecret === undefined) {
        throw new UsageError(`No way to read a secret here: pipe it in, or run ${PROGRAM} config set on a terminal.`);
      }
      storeCredential(deps, name, await deps.io.readSecret(`${name}: `));
    });

  add("get")
    .description("show a stored credential, masked (abcd…wxyz; **** for a password and below 20 characters) unless --reveal; for a helper, its command")
    .argument("<name>", NAMES)
    .option("--reveal", "print the whole value (a helper is run for it), for a script that passes it on — it then is on your screen or in its log")
    .action(async (_name: string, options: { reveal?: boolean }, command: Command) => {
      const name = credentialNameArg(command);
      const store = storeOf(deps);
      const entry = store.stored(name);
      if (entry === undefined) throw new CredentialsError(`No ${name} is stored in ${store.path}; ${PROGRAM} config set ${name} stores one.`);
      if (entry.value !== undefined) deps.addSecret?.(entry.value);
      if (options.reveal !== true) return deps.io.out(shown(name, entry));
      const value = entry.value ?? (await runHelper(entry.helper, { stderr: "inherit" }));
      deps.addSecret?.(value);
      // As stored: the run's redaction (a credential from a flag or a variable that happens to
      // occur in it) would hand a script a wrong value with exit 0.
      (deps.io.outRaw ?? deps.io.out)(value);
    });

  add("unset")
    .description("remove a stored credential")
    .argument("<name>", NAMES)
    .action(async (_name: string, _options: unknown, command: Command) => {
      const name = credentialNameArg(command);
      const store = storeOf(deps);
      if (!store.unset(name)) throw new CredentialsError(`No ${name} is stored in ${store.path}.`);
      logOf(deps).info("config", `Removed ${name} from ${store.path}.`);
    });

  add("list")
    .description("every stored credential, masked (for a helper, its command), and where the file is")
    .action(async (_options: unknown, command: Command) => {
      if (command.args.length > 0) throw new UsageError(`${PROGRAM} config list takes no arguments.`);
      const store = storeOf(deps);
      // Checked first, so a bad entry prints nothing rather than half a list.
      const lines = store.names().map((name) => `${name}  ${shown(name, store.stored(name)!)}`);
      for (const line of lines) deps.io.out(line);
      logOf(deps).info("config", `Credentials file: ${store.path}`);
    });
}
