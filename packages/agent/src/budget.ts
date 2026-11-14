import { AttackgraphError, type Budget } from "@attackgraph/shared";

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

export interface BudgetSnapshot extends TokenUsage {
  turns: number;
  usd: number;
  maxUsd: number;
  maxTurns: number;
}

/**
 * AGT-1: turn and spend accounting for one agent run. Cost is only enforced
 * when pricing is known for the selected model; token counts are always kept.
 */
export class BudgetTracker {
  readonly budget: Budget;
  readonly pricing: ModelPricing | undefined;

  private inputTokens = 0;
  private outputTokens = 0;
  private turns = 0;
  private usd = 0;

  constructor(budget: Budget, pricing?: ModelPricing) {
    if (budget.max_usd <= 0 || budget.max_turns <= 0) {
      throw new AttackgraphError("VALIDATION_ERROR", "budget values must be positive", {
        budget,
      });
    }
    this.budget = budget;
    this.pricing = pricing;
  }

  snapshot(): BudgetSnapshot {
    return {
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      turns: this.turns,
      usd: this.usd,
      maxUsd: this.budget.max_usd,
      maxTurns: this.budget.max_turns,
    };
  }

  /** Record a completed model turn; throws if the turn budget is exhausted. */
  recordTurn(count = 1): void {
    if (count <= 0 || !Number.isInteger(count)) {
      throw new AttackgraphError("VALIDATION_ERROR", "turn count must be a positive integer");
    }
    if (this.turns + count > this.budget.max_turns) {
      throw new AttackgraphError("AGENT_ERROR", "任务已达到最大轮次预算", {
        maxTurns: this.budget.max_turns,
        turns: this.turns,
      });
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

  remainingUsd(): number | null {
    if (this.pricing === undefined) return null;
    return Math.max(0, this.budget.max_usd - this.usd);
  }

  remainingTurns(): number {
    return Math.max(0, this.budget.max_turns - this.turns);
  }

  /** Throws when either limit is exhausted. */
  assertWithinBudget(): void {
    if (this.turns > this.budget.max_turns) {
      throw new AttackgraphError("AGENT_ERROR", "任务已达到最大轮次预算", {
        maxTurns: this.budget.max_turns,
        turns: this.turns,
      });
    }
    if (this.pricing !== undefined && this.usd > this.budget.max_usd) {
      throw new AttackgraphError("AGENT_ERROR", "任务已达到最大预算", {
        maxUsd: this.budget.max_usd,
        usd: this.usd,
      });
    }
  }
}

/** Pricing can be supplied by profiles; document the expected shape. */
export function pricingForModel(table: PricingTable, model: string): ModelPricing | undefined {
  return table[model];
}
