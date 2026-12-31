import { basename, dirname, join, resolve } from "node:path";

/**
 * Where [file] is, seen from the folder [from]. Throws when that is inside a
 * git checkout: one commit too many would publish what someone sent privately.
 * [realFolder] follows links, because a link can lead into a checkout.
 */
export function outputPath(
  file: string,
  from: string,
  exists: (path: string) => boolean,
  realFolder: (folder: string) => string,
): string {
  const path = resolve(from, file);
  const parent = realFolder(dirname(path));
  for (let folder = parent; ; folder = dirname(folder)) {
    if (exists(join(folder, ".git"))) {
      throw new Error(`Save the log outside ${folder}, where it could be committed by mistake.`);
    }
    if (folder === dirname(folder)) return join(parent, basename(path));
  }
}
