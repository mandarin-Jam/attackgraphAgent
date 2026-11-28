import { join } from "node:path";
import { runCli } from "@attackgraph/cli";

// esbuild emits CommonJS, so __dirname points at the packaged `dist/`.
declare const __dirname: string;

const packageRoot = join(__dirname, "..");
process.env.ATTACKGRAPH_UI_DIR ??= join(packageRoot, "web");
process.env.ATTACKGRAPH_TEST_LAB ??= join(packageRoot, "dist", "web-ctf-lab.mjs");

runCli(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  },
);
