import fs from "node:fs";
import path from "node:path";
import type { CostAccountingStatus, ExtractionApproach } from "./schema.js";

export interface UsageLedgerEntry {
  attemptId?: string;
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
  projectedMaxCostMyr: number | null;
  estimatedCostUsd: number | null;
  estimatedCostMyr: number | null;
  potentialChargeableCostMyr: number | null;
  costStatus: CostAccountingStatus;
  usdToMyrRate: number;
}

export interface UsageLedgerTotals {
  budgetedRequestsAttempted: number;
  budgetedRequestsSucceeded: number;
  budgetedRequestsFailed: number;
  potentiallyChargeableUnknownUsageCount: number;
  cacheHits: number;
  totalInputTokens: number;
  totalCachedInputTokens: number;
  totalOutputTokens: number;
  totalThinkingTokens: number;
  totalTokens: number;
  totalEstimatedCostUsd: number;
  totalEstimatedCostMyr: number;
  totalPotentialChargeableReserveMyr: number;
  totalConservativeCommittedSpendMyr: number;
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
    potentiallyChargeableUnknownUsageCount: 0,
    cacheHits: 0,
    totalInputTokens: 0,
    totalCachedInputTokens: 0,
    totalOutputTokens: 0,
    totalThinkingTokens: 0,
    totalTokens: 0,
    totalEstimatedCostUsd: 0,
    totalEstimatedCostMyr: 0,
    totalPotentialChargeableReserveMyr: 0,
    totalConservativeCommittedSpendMyr: 0,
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

    if (
      e.costStatus === "measured-from-usage" ||
      (e.costStatus === undefined && e.estimatedCostMyr !== null && e.estimatedCostMyr !== undefined)
    ) {
      t.totalEstimatedCostUsd += e.estimatedCostUsd ?? 0;
      t.totalEstimatedCostMyr += e.estimatedCostMyr ?? 0;
    } else if (
      e.costStatus === "potentially-chargeable-unknown-usage" ||
      (e.costStatus === undefined && e.countedTowardBudget && e.estimatedCostMyr === null)
    ) {
      t.potentiallyChargeableUnknownUsageCount += 1;
      t.totalPotentialChargeableReserveMyr += e.potentialChargeableCostMyr ?? e.projectedMaxCostMyr ?? 0;
    }
  }
  t.totalEstimatedCostUsd = Number(t.totalEstimatedCostUsd.toFixed(6));
  t.totalEstimatedCostMyr = Number(t.totalEstimatedCostMyr.toFixed(6));
  t.totalPotentialChargeableReserveMyr = Number(t.totalPotentialChargeableReserveMyr.toFixed(6));
  t.totalConservativeCommittedSpendMyr = Number(
    (t.totalEstimatedCostMyr + t.totalPotentialChargeableReserveMyr).toFixed(6)
  );
  return t;
}

/**
 * Persistent local JSON usage ledger tracking cumulative budgeted requests,
 * measured token spend, AND conservative chargeable reserves for failed/interrupted
 * calls without usage metadata across EXP-06 invocations.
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
    if (entry.attemptId) {
      const idx = this.data.entries.findIndex((e) => e.attemptId === entry.attemptId);
      if (idx >= 0) {
        this.data.entries[idx] = entry;
        this.persist();
        return this.getTotals();
      }
    }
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
