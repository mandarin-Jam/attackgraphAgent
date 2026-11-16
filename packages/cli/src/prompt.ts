import { createInterface } from "node:readline/promises";

export interface Prompter {
  text(label: string, defaultValue?: string): Promise<string>;
  /** Read a value without echoing it to the terminal (API keys, tokens). */
  secret(label: string): Promise<string>;
  list(label: string, defaults: string[]): Promise<string[]>;
  choice<T extends string>(label: string, choices: readonly T[], defaultValue: T): Promise<T>;
  confirm(label: string, defaultValue: boolean): Promise<boolean>;
  close?(): void;
}

export function abortError(message: string): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

/**
 * Raw-mode line reader that never writes typed characters to the terminal.
 * Backspace edits, Enter accepts, Ctrl+C/Ctrl+D cancels.
 */
export function readSecretLine(
  input: NodeJS.ReadStream,
  output: NodeJS.WritableStream,
  label: string,
): Promise<string> {
  output.write(`${label}: `);
  input.setRawMode(true);
  input.resume();
  return new Promise<string>((resolve, reject) => {
    let value = "";
    const cleanup = () => {
      input.off("data", onData);
      input.off("error", onError);
      input.setRawMode(false);
      input.pause();
    };
    const finish = (result: string) => {
      output.write("\n");
      cleanup();
      resolve(result);
    };
    const fail = (error: Error) => {
      output.write("\n");
      cleanup();
      reject(error);
    };
    const onError = (error: Error) => fail(error);
    const onData = (chunk: Buffer | string) => {
      for (const char of chunk.toString("utf8")) {
        if (char === "\r" || char === "\n") {
          finish(value);
          return;
        }
        if (char === "\u0003" || char === "\u0004") {
          fail(abortError("输入已取消"));
          return;
        }
        if (char === "\u007f" || char === "\b") {
          value = value.slice(0, -1);
          continue;
        }
        if (char === "\t" || char >= " ") value += char;
      }
    };
    input.on("data", onData);
    input.once("error", onError);
  });
}

/** Interactive prompt implementation backed by readline. */
export class ReadlinePrompter implements Prompter {
  private readonly input: NodeJS.ReadableStream;
  private readonly output: NodeJS.WritableStream;
  private rl: ReturnType<typeof createInterface>;

  constructor(
    input: NodeJS.ReadableStream = process.stdin,
    output: NodeJS.WritableStream = process.stdout,
  ) {
    this.input = input;
    this.output = output;
    this.rl = createInterface({ input, output });
  }

  async secret(label: string): Promise<string> {
    const input = this.input as NodeJS.ReadStream;
    if (input.isTTY !== true || typeof input.setRawMode !== "function") {
      return this.text(label);
    }
    // Readline owns stdin; close it so raw-mode input is not consumed twice.
    this.rl.close();
    try {
      return await readSecretLine(input, this.output, label);
    } finally {
      this.rl = createInterface({ input: this.input, output: this.output });
    }
  }

  async text(label: string, defaultValue?: string): Promise<string> {
    const suffix = defaultValue === undefined || defaultValue === "" ? "" : ` [${defaultValue}]`;
    const answer = (await this.rl.question(`${label}${suffix}: `)).trim();
    return answer === "" ? (defaultValue ?? "") : answer;
  }

  async list(label: string, defaults: string[]): Promise<string[]> {
    const joined = defaults.join(", ");
    const answer = await this.text(`${label}（逗号分隔）`, joined);
    return answer
      .split(/[,，]/)
      .map((value) => value.trim())
      .filter((value) => value.length > 0);
  }

  async choice<T extends string>(
    label: string,
    choices: readonly T[],
    defaultValue: T,
  ): Promise<T> {
    for (;;) {
      const answer = (
        await this.text(`${label}（${choices.join("/")}）`, defaultValue)
      ).toLowerCase();
      const match = choices.find((choice) => choice === answer);
      if (match !== undefined) return match;
      this.rl.write(`无效选项: ${answer}\n`);
    }
  }

  async confirm(label: string, defaultValue: boolean): Promise<boolean> {
    const hint = defaultValue ? "Y/n" : "y/N";
    for (;;) {
      const answer = (await this.rl.question(`${label} [${hint}]: `)).trim().toLowerCase();
      if (answer === "") return defaultValue;
      if (answer === "y" || answer === "yes") return true;
      if (answer === "n" || answer === "no") return false;
      this.rl.write("请输入 y 或 n。\n");
    }
  }

  close(): void {
    this.rl.close();
  }
}

/** Fill the effective task spec through interactive questions (CLI-2). */
export async function promptTaskOverrides(
  prompter: Prompter,
  base: {
    name: string;
    targets: string[];
    mode: "single" | "multi";
    model: string;
  },
): Promise<{
  name: string;
  targets: string[];
  mode: "single" | "multi";
  model: string;
}> {
  let name = await prompter.text("任务名称", base.name);
  while (name.length === 0) {
    name = await prompter.text("任务名称不能为空，请输入任务名称");
  }

  let targets = await prompter.list("目标", base.targets);
  while (targets.length === 0) {
    targets = await prompter.list("目标不能为空，请输入目标", []);
  }

  const mode = await prompter.choice("任务模式", ["single", "multi"] as const, base.mode);

  let model = await prompter.text("模型（provider/model）", base.model);
  while (model.length === 0) {
    model = await prompter.text("模型不能为空，请输入模型（provider/model）");
  }

  return { name, targets, mode, model };
}
