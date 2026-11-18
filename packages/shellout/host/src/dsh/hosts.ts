/**
 * Named hosts the `shell` tool can target.
 *
 * A host entry is everything the attach command needs: how to reach the machine
 * over ssh, where its runner keeps state, and which shell to run commands in.
 * Aliases are the only thing the model names, so a typo is answered with the
 * closest configured names instead of a shell error from a wrong machine.
 */

/** One configured host. */
export interface HostEntry {
  /** ssh destination: an alias from `~/.ssh/config`, or a configured `user@host`. */
  readonly target: string;
  /** ssh argv words before the destination; defaults to `['ssh', '-o', 'BatchMode=yes']`. */
  readonly ssh?: readonly string[];
  /** Remote state root; defaults to the host's `~/.dsh-shellout`. */
  readonly root?: string;
  /** Runner binary on this controller used to attach; defaults to `dsh-shellout-runner`. */
  readonly runner?: string;
  /** Working directory for commands here; defaults to the remote home. */
  readonly cwd?: string;
  /** Shell that runs the command; defaults to `/bin/bash` locally, `bash` on a host. */
  readonly shell?: string;
  /**
   * How commands run here. `runner` gives adoption and history and needs a Linux
   * host this plane can bootstrap; `ssh` runs through the host's own ssh without
   * installing anything. Omitted means choose by probing the host once.
   */
  readonly mode?: HostMode;
}

/** How a host executes commands. */
export type HostMode = "runner" | "ssh";

/** Alias to host. */
export type Hosts = Readonly<Record<string, HostEntry>>;

/** Characters a configured ssh destination may carry. */
const TARGET_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._@:%-]*$/;
/** Bracketed IPv6 destination, with an optional user and port. */
const IPV6_TARGET = /^(?:[A-Za-z0-9_][A-Za-z0-9._-]*@)?\[[0-9A-Fa-f:.]+\](?::\d+)?$/;

/**
 * Refuse a destination ssh could read as an option.
 * @param target - configured destination.
 * @throws when the destination starts with `-` or carries whitespace/control.
 */
export function assertTarget(target: string): void {
  if (typeof target !== "string" || (!TARGET_PATTERN.test(target) && !IPV6_TARGET.test(target))) {
    throw new Error(
      `shell: invalid ssh target ${JSON.stringify(target)}; configure an alias or user@host without whitespace or option prefixes`,
    );
  }
}

/** Distances above this are not worth offering as a suggestion. */
const MAX_SUGGESTION_DISTANCE = 3;

/** Levenshtein distance, bounded by the shorter string. */
function distance(left: string, right: string): number {
  const a = [...left.toLowerCase()];
  const b = [...right.toLowerCase()];
  const rows = a.length + 1;
  const columns = b.length + 1;
  let previous = Array.from({ length: columns }, (_, index) => index);
  for (let row = 1; row < rows; row += 1) {
    const current = [row];
    for (let column = 1; column < columns; column += 1) {
      current[column] = Math.min(
        previous[column]! + 1,
        current[column - 1]! + 1,
        previous[column - 1]! + (a[row - 1] === b[column - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[columns - 1]!;
}

/**
 * Aliases that look like the one the caller asked for.
 * @param hosts - configured aliases.
 * @param wanted - the alias that does not exist.
 * @returns up to three candidates, closest first.
 */
export function suggestAliases(hosts: Hosts, wanted: string): string[] {
  return Object.keys(hosts)
    .map((alias) => ({ alias, cost: distance(alias, wanted) }))
    .filter(({ cost }) => cost <= MAX_SUGGESTION_DISTANCE)
    .sort((left, right) => left.cost - right.cost || left.alias.localeCompare(right.alias))
    .slice(0, 3)
    .map(({ alias }) => alias);
}

/**
 * Look up one host.
 *
 * A name the account's ssh config defines is a host in its own right, so the
 * configuration does not have to repeat every machine it can already reach.
 *
 * @param hosts - configured aliases.
 * @param alias - the name the caller used.
 * @param options - `aliases` from the ssh config; empty disables the fallback.
 * @returns the entry, synthesized from the alias when only ssh knows it.
 * @throws when nobody defines the name, naming the closest known ones.
 */
export function resolveHost(
  hosts: Hosts,
  alias: string,
  options: { readonly aliases?: readonly string[] } = {},
): HostEntry {
  const entry = Object.hasOwn(hosts, alias) ? hosts[alias] : undefined;
  if (entry !== undefined) {
    assertTarget(entry.target);
    return entry;
  }
  const aliases = options.aliases ?? [];
  // The registry (explicit hosts plus ssh config) is the allowlist. A bare
  // user@host is not: accepting one would let the model choose the destination
  // of the controller's ssh credentials.
  if (aliases.includes(alias)) {
    assertTarget(alias);
    return { target: alias };
  }
  const known = [...new Set([...Object.keys(hosts), ...aliases])].sort();
  const suggestions = suggestAliases(
    Object.fromEntries(known.map((name) => [name, { target: name }])),
    alias,
  );
  const hint = suggestions.length > 0 ? ` Did you mean ${suggestions.join(", ")}?` : "";
  const shown = known.slice(0, 20).join(", ");
  const more = known.length > 20 ? `, and ${String(known.length - 20)} more` : "";
  return fail(
    `unknown remote_host "${alias}".${hint}${known.length > 0 ? ` Known hosts: ${shown}${more}.` : " No hosts are configured and the ssh config defines none."}`,
  );
}

/** Throw, in a position the compiler still types as `HostEntry`. */
function fail(message: string): never {
  throw new Error(`shell: ${message}`);
}

/**
 * Split an `user@host:port` target into what `ssh` needs.
 *
 * A person who already knows an address should not have to write ssh argv for
 * it, and the shorthand has to keep working when a host entry has no `ssh` list.
 *
 * @param target - alias, `user@host`, or `user@host:port`.
 * @returns the ssh destination and the port when the target carried one.
 */
export function splitTarget(target: string): {
  readonly destination: string;
  readonly port?: string;
} {
  const colon = target.lastIndexOf(":");
  if (colon === -1) return { destination: target };
  const port = target.slice(colon + 1);
  // A bare IPv6 address has no port; only digits after the last colon count.
  if (!/^\d+$/.test(port)) return { destination: target };
  return { destination: target.slice(0, colon), port };
}

/**
 * The ssh words for a host, with an explicit port when the target carried one.
 * @param entry - configured host.
 * @returns argv words before the destination.
 */
export function sshWordsFor(entry: HostEntry): string[] {
  assertTarget(entry.target);
  const { port } = splitTarget(entry.target);
  const words = [...(entry.ssh ?? ["ssh", "-o", "BatchMode=yes"])];
  if (port !== undefined && !words.includes("-p")) words.push("-p", port);
  return words;
}

/**
 * The attach argv that reaches one host.
 * @param entry - configured host.
 * @returns argv for the transport command.
 */
export function attachArgv(entry: HostEntry, defaultRunner = "dsh-shellout-runner"): string[] {
  assertTarget(entry.target);
  const argv = [
    entry.runner ?? defaultRunner,
    "--mode",
    "attach",
    "--host",
    splitTarget(entry.target).destination,
  ];
  for (const word of sshWordsFor(entry)) argv.push("--ssh", word);
  if (entry.root !== undefined) argv.push("--remote-root", entry.root);
  return argv;
}
