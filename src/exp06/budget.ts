export interface NetworkOperationLogEntry {
  timestamp: string;
  operation: string;
  modelId?: string;
  outcome: string;
  durationMs: number;
  countedTowardInferenceBudget: boolean;
  estimatedCostMyr?: number | null;
}

export interface PreflightImageCheck {
  byteLength: number;
  widthPx: number;
  heightPx: number;
}

export interface BudgetGuardInitialState {
  priorAttemptedRequests?: number;
  priorEstimatedSpendMyr?: number;
  maxEstimatedSpendMyr?: number;
}

export class RequestBudgetGuard {
  private readonly priorAttempted: number;
  private readonly priorSpendMyr: number;
  private sessionAttempted = 0;
  private sessionSucceeded = 0;
  private sessionFailed = 0;
  private sessionEstimatedSpendMyr = 0;
  private halted = false;
  private haltCategory: "quota-or-billing" | "spend-cap" | null = null;
  private stopReason: string | null = null;
  private inFlight = false;
  private readonly networkLog: NetworkOperationLogEntry[] = [];
  public readonly maxEstimatedSpendMyr: number;

  constructor(
    public readonly maxRequests: number,
    public readonly maxImageBytes: number,
    public readonly maxImagePixels: number,
    initial?: BudgetGuardInitialState
  ) {
    this.priorAttempted = Math.max(0, initial?.priorAttemptedRequests ?? 0);
    this.priorSpendMyr = Math.max(0, initial?.priorEstimatedSpendMyr ?? 0);
    this.maxEstimatedSpendMyr = initial?.maxEstimatedSpendMyr ?? 5.0;

    if (this.priorSpendMyr >= this.maxEstimatedSpendMyr) {
      this.halted = true;
      this.haltCategory = "spend-cap";
      this.stopReason = `Persisted cumulative estimated spend (RM${this.priorSpendMyr.toFixed(4)}) already reached RM${this.maxEstimatedSpendMyr.toFixed(2)} experimental budget.`;
    }
  }

  public getCumulativeAttempted(): number {
    return this.priorAttempted + this.sessionAttempted;
  }

  public getCumulativeEstimatedSpendMyr(): number {
    return Number((this.priorSpendMyr + this.sessionEstimatedSpendMyr).toFixed(6));
  }

  public checkPreflight(img: PreflightImageCheck): { ok: boolean; reason?: string; code?: string } {
    if (this.inFlight) {
      return {
        ok: false,
        code: "concurrent",
        reason: "Concurrent inference rejected: EXP-06 requires strict sequential execution.",
      };
    }
    if (this.halted) {
      return {
        ok: false,
        code: this.haltCategory === "spend-cap" ? "spend-cap" : "quota-stopped",
        reason: `Live execution halted (${this.haltCategory}): ${this.stopReason ?? "unknown"}`,
      };
    }
    if (this.getCumulativeEstimatedSpendMyr() >= this.maxEstimatedSpendMyr) {
      this.halted = true;
      this.haltCategory = "spend-cap";
      this.stopReason = `Experimental spend cap reached (RM${this.getCumulativeEstimatedSpendMyr().toFixed(4)} >= RM${this.maxEstimatedSpendMyr.toFixed(2)}).`;
      return { ok: false, code: "spend-cap", reason: this.stopReason };
    }
    if (this.getCumulativeAttempted() >= this.maxRequests) {
      return {
        ok: false,
        code: "budget-exhausted",
        reason: `Request budget exhausted (${this.getCumulativeAttempted()}/${this.maxRequests} cumulative attempts used).`,
      };
    }
    if (img.byteLength <= 0) {
      return { ok: false, code: "preflight-rejected", reason: "Input image is empty (0 bytes)." };
    }
    if (img.byteLength > this.maxImageBytes) {
      return {
        ok: false,
        code: "preflight-rejected",
        reason: `Input image exceeds preflight byte limit (${img.byteLength} > ${this.maxImageBytes} bytes).`,
      };
    }
    const pixels = img.widthPx * img.heightPx;
    if (pixels <= 0 || pixels > this.maxImagePixels) {
      return {
        ok: false,
        code: "preflight-rejected",
        reason: `Input image pixel count (${img.widthPx}x${img.heightPx} = ${pixels}) violates preflight limit (1..${this.maxImagePixels}).`,
      };
    }
    return { ok: true };
  }

  /**
   * Reserves one sequential attempt slot BEFORE invoking the provider.
   * Every attempted request—including failures, timeouts, and cancellations—counts against maxRequests.
   */
  public beginAttempt(): void {
    if (this.inFlight) {
      throw new Error("Concurrent request attempted while another request is in flight.");
    }
    if (this.halted) {
      throw new Error(`Budget halted (${this.haltCategory}): ${this.stopReason}`);
    }
    if (this.getCumulativeAttempted() >= this.maxRequests) {
      throw new Error(
        `Request budget exhausted (${this.getCumulativeAttempted()}/${this.maxRequests}).`
      );
    }
    if (this.getCumulativeEstimatedSpendMyr() >= this.maxEstimatedSpendMyr) {
      this.halted = true;
      this.haltCategory = "spend-cap";
      this.stopReason = `Experimental spend cap reached (RM${this.getCumulativeEstimatedSpendMyr().toFixed(4)} >= RM${this.maxEstimatedSpendMyr.toFixed(2)}).`;
      throw new Error(this.stopReason);
    }
    this.inFlight = true;
    this.sessionAttempted += 1;
  }

  public finishAttempt(
    succeeded: boolean,
    quotaOrBillingError?: string | null,
    estimatedCostMyr?: number | null
  ): void {
    this.inFlight = false;
    if (succeeded) {
      this.sessionSucceeded += 1;
    } else {
      this.sessionFailed += 1;
    }
    if (estimatedCostMyr !== null && estimatedCostMyr !== undefined && Number.isFinite(estimatedCostMyr)) {
      this.sessionEstimatedSpendMyr += Math.max(0, estimatedCostMyr);
    }
    if (quotaOrBillingError) {
      this.halted = true;
      this.haltCategory = "quota-or-billing";
      this.stopReason = quotaOrBillingError;
    } else if (this.getCumulativeEstimatedSpendMyr() >= this.maxEstimatedSpendMyr) {
      this.halted = true;
      this.haltCategory = "spend-cap";
      this.stopReason = `Experimental spend cap reached (RM${this.getCumulativeEstimatedSpendMyr().toFixed(4)} >= RM${this.maxEstimatedSpendMyr.toFixed(2)}).`;
    }
  }

  public logNetworkOperation(entry: NetworkOperationLogEntry): void {
    this.networkLog.push(entry);
  }

  public isHalted(): boolean {
    return this.halted;
  }

  public getHaltCategory(): "quota-or-billing" | "spend-cap" | null {
    return this.haltCategory;
  }

  public getStopReason(): string | null {
    return this.stopReason;
  }

  public getSummary() {
    const cumulativeAttempted = this.getCumulativeAttempted();
    const cumulativeSpend = this.getCumulativeEstimatedSpendMyr();
    return {
      maxRequests: this.maxRequests,
      priorAttemptedRequests: this.priorAttempted,
      attemptedRequests: this.sessionAttempted,
      cumulativeAttemptedRequests: cumulativeAttempted,
      succeededRequests: this.sessionSucceeded,
      failedRequests: this.sessionFailed,
      remainingRequests: Math.max(0, this.maxRequests - cumulativeAttempted),
      maxEstimatedSpendMyr: this.maxEstimatedSpendMyr,
      priorEstimatedSpendMyr: Number(this.priorSpendMyr.toFixed(6)),
      sessionEstimatedSpendMyr: Number(this.sessionEstimatedSpendMyr.toFixed(6)),
      cumulativeEstimatedSpendMyr: cumulativeSpend,
      remainingEstimatedSpendMyr: Number(Math.max(0, this.maxEstimatedSpendMyr - cumulativeSpend).toFixed(6)),
      stoppedDueToQuotaOrBilling: this.haltCategory === "quota-or-billing",
      stoppedDueToSpendCap: this.haltCategory === "spend-cap",
      stopReason: this.stopReason,
      networkOperations: [...this.networkLog],
    };
  }
}

export function isQuotaOrBillingError(err: unknown): string | null {
  const status =
    typeof err === "object" && err !== null && "status" in err
      ? Number((err as { status?: unknown }).status)
      : undefined;
  const msg = err instanceof Error ? err.message : String(err);
  const lower = msg.toLowerCase();
  if (
    status === 429 ||
    lower.includes("429") ||
    lower.includes("resource_exhausted") ||
    lower.includes("quota") ||
    lower.includes("rate limit") ||
    lower.includes("billing") ||
    lower.includes("payment required") ||
    lower.includes("spend cap")
  ) {
    return msg;
  }
  return null;
}
