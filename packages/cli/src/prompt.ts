import { createInterface } from "node:readline/promises";

export interface Prompter {
  text(label: string, defaultValue?: string): Promise<string>;
  list(label: string, defaults: string[]): Promise<string[]>;
  choice<T extends string>(label: string, choices: readonly T[], defaultValue: T): Promise<T>;
  confirm(label: string, defaultValue: boolean): Promise<boolean>;
  close?(): void;
}

/** Interactive prompt implementation backed by readline. */
export class ReadlinePrompter implements Prompter {
  private readonly rl: ReturnType<typeof createInterface>;

  constructor(
    input: NodeJS.ReadableStream = process.stdin,
    output: NodeJS.WritableStream = process.stdout,
  ) {
    this.rl = createInterface({ input, output });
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
