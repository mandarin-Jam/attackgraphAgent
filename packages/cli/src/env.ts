import { join } from "node:path";

/**
 * CLI-1: load `<cwd>/.env` before starting the control plane. The file is
 * gitignored and used for local model credentials (never committed). A
 * missing file is not an error; malformed files surface to the caller.
 */
export function loadDotEnv(cwd: string = process.cwd()): boolean {
  try {
    process.loadEnvFile(join(cwd, ".env"));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
