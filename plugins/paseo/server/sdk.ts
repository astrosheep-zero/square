import { access, constants, readFile, realpath } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type * as SquareSdk from "@astrosheep/square";

const packageName = "@astrosheep/square";
let sdk: Promise<typeof SquareSdk> | undefined;

// Paseo evaluates its CJS bundle outside the plugin directory. Resolve the installed
// CLI's package entry, never the executable itself or a workspace-relative path.
async function installedEntry() {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const bin = join(dir, "square");
    try {
      await access(bin, constants.X_OK);
      let root = dirname(await realpath(bin));
      while (root !== dirname(root)) {
        const json = await readFile(join(root, "package.json"), "utf8").catch(() => null);
        if (json) {
          const manifest = JSON.parse(json);
          if (manifest.name === packageName) {
            const main = manifest.exports?.["."];
            const entry = typeof main === "string" ? main : main?.import ?? main?.default ?? manifest.main;
            if (typeof entry === "string") return pathToFileURL(resolve(root, entry)).href;
          }
        }
        root = dirname(root);
      }
    } catch {
      // Not an accessible Square installation. Try the next PATH entry.
    }
  }
  throw new Error("Square is unavailable. Install @astrosheep/square on the Paseo host and put square on PATH.");
}

// Keep the ESM SDK (including its top-level await) out of the CommonJS bundle.
async function load(): Promise<typeof SquareSdk> {
  try {
    return await import(packageName);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND") throw error;
    return import(await installedEntry());
  }
}

export function squareSdk() {
  return sdk ??= load();
}
