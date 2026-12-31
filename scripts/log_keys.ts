/** The keys that open debug logs, each in a file only this user can read. */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { LogKey } from "./sealed_log.ts";

/** Outside the repository, so that no key can be committed. */
const folder = join(homedir(), ".config", "submersion-report-relay", "log-keys");

/** Returns the new file's path. Fails if there is one already. */
export function saveLogKey(key: LogKey): string {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const path = join(folder, `${key.id}.json`);
  writeFileSync(path, `${JSON.stringify(key, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  return path;
}

export function readLogKeys(): LogKey[] {
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return names
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(join(folder, name), "utf8")) as LogKey);
}
