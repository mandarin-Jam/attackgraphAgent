import type { z } from "zod";

export const ERROR_CODES = [
  "VALIDATION_ERROR",
  "INVALID_CONFIG",
  "NOT_FOUND",
  "CONFLICT",
  "INVALID_STATE",
  "RULE_CONFIG_ERROR",
  "SANDBOX_ERROR",
  "AGENT_ERROR",
  "INTERNAL_ERROR",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ErrorShape {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

/** Structured error shared by core, server, and agent boundaries. */
export class AttackgraphError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "AttackgraphError";
    this.code = code;
    this.details = details;
  }

  toJSON(): ErrorShape {
    return {
      code: this.code,
      message: this.message,
      ...(this.details === undefined ? {} : { details: this.details }),
    };
  }
}

export function isAttackgraphError(error: unknown): error is AttackgraphError {
  return error instanceof AttackgraphError;
}

/** Flatten a zod error into a stable, human-readable message. */
export function formatZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.join(".");
      return path.length > 0 ? `${path}: ${issue.message}` : issue.message;
    })
    .join("; ");
}
