import fs from "node:fs";
import path from "node:path";
import type { ExtractionApproach } from "./schema.js";

export interface UsageLedgerEntry {
  timestamp: string;
  runId: string;
  mode: "mock" | "live";
  caseId: string;
  regionId: string;
  approach: ExtractionApproach;
  modelId: string;
  returnedModelVersion: string | null;
  outcome: string;
  validationPassed: boolean;
  cacheHit: boolean;
  countedTowardBudget: boolean;
  durationMs: number;
  inputTokenCount: number | null;
  cachedInputTokenCount: number | null;
  outputTokenCount: number | null;
  thinkingTokenCount: number | null;
  totalTokenCount: number | null;
  estimatedCostUsd: number | null;
  estimatedCostMyr: number | null;
  usdToMyrRate: number;
}

export interface UsageLedgerTotals {
  budgetedRequestsAttempted: number;
  budgetedRequestsSucceeded: number;
  budgetedRequestsFailed: number;
  cacheHits: number;
  totalInputTokens: number;
  totalCachedInputTokens: number;
  totalOutputTokens: number;
  totalThinkingTokens: number;
  totalTokens: number;
  totalEstimatedCostUsd: number;
  totalEstimatedCostMyr: number;
}

export interface PersistedUsageLedgerFile {
  schemaVersion: "exp06-usage-ledger-v1";
  createdAt: string;
  updatedAt: string;
  totals: UsageLedgerTotals;
  entries: UsageLedgerEntry[];
}

function emptyTotals(): UsageLedgerTotals {
  return {
    budgetedRequestsAttempted: 0,
    budgetedRequestsSucceeded: 0,
    budgetedRequestsFailed: 0,
    cacheHits: 0,
    totalInputTokens: 0,
    totalCachedInputTokens: 0,
    totalOutputTokens: 0,
    totalThinkingTokens: 0,
    totalTokens: 0,
    totalEstimatedCostUsd: 0,
    totalEstimatedCostMyr: 0,
  };
}

function recomputeTotals(entries: UsageLedgerEntry[]): UsageLedgerTotals {
  const t = emptyTotals();
  for (const e of entries) {
    if (e.cacheHit) {
      t.cacheHits += 1;
      continue;
    }
    if (e.countedTowardBudget) {
      t.budgetedRequestsAttempted += 1;
      if (e.outcome === "success" && e.validationPassed) {
        t.budgetedRequestsSucceeded += 1;
      } else {
        t.budgetedRequestsFailed += 1;
      }
    }
    t.totalInputTokens += e.inputTokenCount ?? 0;
    t.totalCachedInputTokens += e.cachedInputTokenCount ?? 0;
    t.totalOutputTokens += e.outputTokenCount ?? 0;
    t.totalThinkingTokens += e.thinkingTokenCount ?? 0;
    t.totalTokens += e.totalTokenCount ?? 0;
    t.totalEstimatedCostUsd += e.estimatedCostUsd ?? 0;
    t.totalEstimatedCostMyr += e.estimatedCostMyr ?? 0;
  }
  t.totalEstimatedCostUsd = Number(t.totalEstimatedCostUsd.toFixed(6));
  t.totalEstimatedCostMyr = Number(t.totalEstimatedCostMyr.toFixed(6));
  return t;
}

/**
 * Persistent local JSON usage ledger tracking cumulative budgeted requests,
 * token usage, and estimated USD/MYR spend across EXP-06 invocations.
 */
export class PersistentUsageLedger {
  private data: PersistedUsageLedgerFile;

  constructor(public readonly filePath: string) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.data = this.loadOrInit();
  }

  private loadOrInit(): PersistedUsageLedgerFile {
    if (fs.existsSync(this.filePath)) {
      const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as PersistedUsageLedgerFile;
      if (raw && raw.schemaVersion === "exp06-usage-ledger-v1" && Array.isArray(raw.entries)) {
        raw.totals = recomputeTotals(raw.entries);
        return raw;
      }
    }
    const now = new Date().toISOString();
    return {
      schemaVersion: "exp06-usage-ledger-v1",
      createdAt: now,
      updatedAt: now,
      totals: emptyTotals(),
      entries: [],
    };
  }

  private persist(): void {
    this.data.updatedAt = new Date().toISOString();
    this.data.totals = recomputeTotals(this.data.entries);
    const tmpPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmpPath, this.filePath);
  }

  public append(entry: UsageLedgerEntry): UsageLedgerTotals {
    this.data.entries.push(entry);
    this.persist();
    return this.getTotals();
  }

  public getTotals(): UsageLedgerTotals {
    return { ...this.data.totals };
  }

  public getSnapshot(): PersistedUsageLedgerFile {
    return {
      ...this.data,
      totals: { ...this.data.totals },
      entries: [...this.data.entries],
    };
  }

  public reset(): void {
    const now = new Date().toISOString();
    this.data = {
      schemaVersion: "exp06-usage-ledger-v1",
      createdAt: now,
      updatedAt: now,
      totals: emptyTotals(),
      entries: [],
    };
    this.persist();
  }
}
