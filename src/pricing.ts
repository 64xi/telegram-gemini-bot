import type { ModelUsageStats, UsageStats } from "./types.js";

export interface ModelPricing {
  /** 每百万输入 Token 价格（美元） */
  inputPerMillion: number;
  /** 每百万输出 Token 价格（含思考 Token，美元） */
  outputPerMillion: number;
}

const MODEL_PRICING_RULES: Array<{ pattern: RegExp; pricing: ModelPricing }> = [
  { pattern: /^gemini-(?:4-)?helium\b/i, pricing: { inputPerMillion: 1.5, outputPerMillion: 7.5 } },
  { pattern: /^gemini-4-hydrogen\b/i, pricing: { inputPerMillion: 1.5, outputPerMillion: 7.5 } },
  { pattern: /^gemini-4-neon\b/i, pricing: { inputPerMillion: 3.0, outputPerMillion: 15.0 } },
  { pattern: /^gemini-4-argon\b/i, pricing: { inputPerMillion: 4.0, outputPerMillion: 20.0 } },
  { pattern: /^gemini-4-carbon\b/i, pricing: { inputPerMillion: 4.0, outputPerMillion: 20.0 } },
  { pattern: /^gemini-.*flash-lite\b/i, pricing: { inputPerMillion: 0.1, outputPerMillion: 0.4 } },
  { pattern: /^gemini-3.*pro\b/i, pricing: { inputPerMillion: 2.0, outputPerMillion: 12.0 } },
  { pattern: /^gemini-2\.5-pro\b/i, pricing: { inputPerMillion: 1.25, outputPerMillion: 10.0 } },
  { pattern: /^gemini-pro-latest\b/i, pricing: { inputPerMillion: 2.0, outputPerMillion: 12.0 } },
  { pattern: /^gemini-.*flash/i, pricing: { inputPerMillion: 0.3, outputPerMillion: 2.5 } },
];

const DEFAULT_FALLBACK_PRICING: ModelPricing = {
  inputPerMillion: 1.5,
  outputPerMillion: 7.5,
};

export function getModelPricing(model: string): ModelPricing {
  const normalized = model.trim();
  for (const rule of MODEL_PRICING_RULES) {
    if (rule.pattern.test(normalized)) {
      return rule.pricing;
    }
  }
  return DEFAULT_FALLBACK_PRICING;
}

export function estimateModelCostUsd(
  model: string,
  inputTokens: number,
  outputTokens: number
): number {
  const pricing = getModelPricing(model);
  const inputCost = (Math.max(0, inputTokens) / 1_000_000) * pricing.inputPerMillion;
  const outputCost = (Math.max(0, outputTokens) / 1_000_000) * pricing.outputPerMillion;
  return inputCost + outputCost;
}

export interface UsageCostBreakdown {
  totalCostUsd: number;
  byModel: Array<{
    model: string;
    stats: ModelUsageStats;
    costUsd: number;
  }>;
  unattributedCostUsd: number;
}

export function estimateUsageCost(
  usage: UsageStats,
  fallbackModel: string
): UsageCostBreakdown {
  const byModelRecord = usage.byModel ?? {};
  const entries = Object.entries(byModelRecord)
    .filter(([, stats]) => stats.requestCount > 0 || stats.inputTokens > 0 || stats.outputTokens > 0)
    .map(([model, stats]) => ({
      model,
      stats,
      costUsd: estimateModelCostUsd(model, stats.inputTokens, stats.outputTokens),
    }));

  entries.sort((a, b) => b.costUsd - a.costUsd);

  const trackedInput = entries.reduce((sum, e) => sum + e.stats.inputTokens, 0);
  const trackedOutput = entries.reduce((sum, e) => sum + e.stats.outputTokens, 0);
  const trackedCost = entries.reduce((sum, e) => sum + e.costUsd, 0);

  // 兼容升级前的历史累计 Token（当时尚未按模型分桶统计）
  const remainderInput = Math.max(0, usage.totalInputTokens - trackedInput);
  const remainderOutput = Math.max(0, usage.totalOutputTokens - trackedOutput);
  const unattributedCostUsd =
    remainderInput > 0 || remainderOutput > 0
      ? estimateModelCostUsd(fallbackModel, remainderInput, remainderOutput)
      : 0;

  return {
    totalCostUsd: trackedCost + unattributedCostUsd,
    byModel: entries,
    unattributedCostUsd,
  };
}

export function formatUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) {
    return "$0.0000";
  }
  if (amount < 0.01) {
    return `$${amount.toFixed(4)}`;
  }
  if (amount < 1) {
    return `$${amount.toFixed(3)}`;
  }
  return `$${amount.toFixed(2)}`;
}
