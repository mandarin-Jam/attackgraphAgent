// UI-8: start a throwaway API instance seeded with the committed e2e fixture.
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startHttpServer, TaskService } from "../../server/dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, "__fixtures__", "runs", "task-demo");
const runsRoot = join(here, ".runs");
const runDir = join(runsRoot, "task-demo");
const port = Number(process.env.ATTACKGRAPH_E2E_PORT ?? 8787);

await rm(runsRoot, { recursive: true, force: true });
await mkdir(runsRoot, { recursive: true });
await cp(fixture, runDir, { recursive: true });

const runJson = JSON.parse(await readFile(join(runDir, "run.json"), "utf8"));
runJson.runDir = runDir;
await writeFile(join(runDir, "run.json"), `${JSON.stringify(runJson, null, 2)}\n`);

const service = new TaskService({ runsRoot });
await service.init();
const http = await startHttpServer(service, { host: "127.0.0.1", port });

console.log(`e2e api listening on ${http.url}`);

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  await service.stop();
  const closed = http.close();
  http.server.closeAllConnections();
  await closed;
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
