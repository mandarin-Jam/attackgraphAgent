import { AttackgraphError } from "@attackgraph/shared";

export interface ModelPricing {
  /** USD per one million input tokens. */
  inputPerMillionUsd: number;
  /** USD per one million output tokens. */
  outputPerMillionUsd: number;
}

export type PricingTable = Readonly<Record<string, ModelPricing>>;

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface UsageSnapshot extends TokenUsage {
  turns: number;
  usd: number;
}

/**
 * Token and turn accounting for one agent run. There is no spend or turn
 * ceiling: counts are kept for reporting only.
 */
export class UsageTracker {
  readonly pricing: ModelPricing | undefined;

  private inputTokens = 0;
  private outputTokens = 0;
  private turns = 0;
  private usd = 0;

  constructor(pricing?: ModelPricing) {
    this.pricing = pricing;
  }

  snapshot(): UsageSnapshot {
    return {
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      turns: this.turns,
      usd: this.usd,
    };
  }

  /** Record completed model turns. */
  recordTurn(count = 1): void {
    if (count <= 0 || !Number.isInteger(count)) {
      throw new AttackgraphError("VALIDATION_ERROR", "turn count must be a positive integer");
    }
    this.turns += count;
  }

  /** Record token usage and update the spend estimate when pricing exists. */
  recordUsage(usage: TokenUsage): void {
    const input = Math.max(0, Math.trunc(usage.inputTokens));
    const output = Math.max(0, Math.trunc(usage.outputTokens));
    this.inputTokens += input;
    this.outputTokens += output;
    if (this.pricing !== undefined) {
      this.usd +=
        (input * this.pricing.inputPerMillionUsd + output * this.pricing.outputPerMillionUsd) /
        1_000_000;
    }
  }
}

/** Pricing can be supplied by callers; document the expected shape. */
export function pricingForModel(table: PricingTable, model: string): ModelPricing | undefined {
  return table[model];
}
