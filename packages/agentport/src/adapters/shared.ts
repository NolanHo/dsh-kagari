import { access, constants } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";

/** Plain JSON-like object record used across external adapter payloads. */
export type AdapterRecord = Record<string, unknown>;

/** Type guard for non-null, non-array plain objects. */
export function isObject(value: unknown): value is AdapterRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read a string property from an unknown object value. */
export function readString(value: unknown, key: string): string | undefined {
  if (!isObject(value)) return undefined;
  const field = value[key];
  return typeof field === "string" ? field : undefined;
}

/** Resolve a positive finite timeout override or fall back to `fallback`. */
export function readTimeout(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Resolve adapter permission mode to `"allow"` or `"reject"`. */
export function readPermission(
  value: string | undefined,
  options?: { readonly acceptApproveForMe?: boolean },
): "allow" | "reject" {
  if (value === "allow") return "allow";
  if (options?.acceptApproveForMe === true && value === "approve-for-me") return "allow";
  return "reject";
}

/** Return true if `command` resolves to an executable file on disk or `PATH`. */
export async function executableExists(command: string): Promise<boolean> {
  if (command.includes("/") || command.includes("\\")) return await canExecute(command);
  const path = process.env.PATH ?? "";
  for (const entry of path.split(delimiter)) {
    if (entry === "") continue;
    if (await canExecute(join(entry, command))) return true;
  }
  return false;
}

/** Return true if `path` exists and is executable by the current process. */
export async function canExecute(path: string): Promise<boolean> {
  try {
    await access(isAbsolute(path) ? path : join(process.cwd(), path), constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
