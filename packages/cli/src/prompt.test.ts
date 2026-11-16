import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { ReadlinePrompter, readSecretLine } from "./prompt.js";

class FakeTty extends PassThrough {
  isTTY = true;
  raw = false;

  setRawMode(mode: boolean): this {
    this.raw = mode;
    return this;
  }
}

function collect(stream: PassThrough): () => string {
  let text = "";
  stream.on("data", (chunk: Buffer) => {
    text += chunk.toString("utf8");
  });
  return () => text;
}

describe("readSecretLine", () => {
  it("returns the typed value without echoing it", async () => {
    const input = new FakeTty();
    const output = new PassThrough();
    const echoed = collect(output);

    const pending = readSecretLine(input as unknown as NodeJS.ReadStream, output, "API_KEY");
    input.write("sk-secret\r");

    await expect(pending).resolves.toBe("sk-secret");
    expect(echoed()).toContain("API_KEY: ");
    expect(echoed()).not.toContain("sk-secret");
    expect(input.raw).toBe(false);
  });

  it("honors backspace while staying concealed", async () => {
    const input = new FakeTty();
    const output = new PassThrough();
    const echoed = collect(output);

    const pending = readSecretLine(input as unknown as NodeJS.ReadStream, output, "API_KEY");
    input.write("sk-x\u007fsecret\n");

    await expect(pending).resolves.toBe("sk-secret");
    expect(echoed()).not.toContain("sk-secret");
  });

  it("rejects Ctrl+C and restores cooked mode", async () => {
    const input = new FakeTty();
    const output = new PassThrough();

    const pending = readSecretLine(input as unknown as NodeJS.ReadStream, output, "API_KEY");
    input.write("sk-\u0003");

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(input.raw).toBe(false);
  });
});

describe("ReadlinePrompter.secret", () => {
  it("falls back to a regular prompt when input is not a TTY", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const prompter = new ReadlinePrompter(input, output);

    const pending = prompter.secret("API_KEY");
    input.write("sk-piped\n");

    await expect(pending).resolves.toBe("sk-piped");
    prompter.close();
  });
});
