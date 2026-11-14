import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadDotEnv } from "./env.js";

let root: string;
const KEY = "ATTACKGRAPH_TEST_ENV_KEY";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "attackgraph-env-"));
  delete process.env[KEY];
});

afterEach(async () => {
  delete process.env[KEY];
  await rm(root, { recursive: true, force: true });
});

describe("loadDotEnv", () => {
  it("loads a local .env file into process.env", async () => {
    await writeFile(join(root, ".env"), `${KEY}=from-dotenv\n`, "utf8");
    expect(loadDotEnv(root)).toBe(true);
    expect(process.env[KEY]).toBe("from-dotenv");
  });

  it("ignores a missing .env file", () => {
    expect(loadDotEnv(root)).toBe(false);
  });

  it("does not overwrite an existing environment variable", async () => {
    process.env[KEY] = "from-shell";
    await writeFile(join(root, ".env"), `${KEY}=from-dotenv\n`, "utf8");
    loadDotEnv(root);
    expect(process.env[KEY]).toBe("from-shell");
  });
});
