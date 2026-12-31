import { dirname, join, resolve } from "node:path";

/**
 * Where [file] is, seen from the folder [from]. Throws when that is inside a
 * git checkout: one commit too many would publish what someone sent privately.
 */
export function outputPath(file: string, from: string, exists: (path: string) => boolean): string {
  const path = resolve(from, file);
  for (let folder = dirname(path); ; folder = dirname(folder)) {
    if (exists(join(folder, ".git"))) {
      throw new Error(`Save the log outside ${folder}, where it could be committed by mistake.`);
    }
    if (folder === dirname(folder)) return path;
  }
}
