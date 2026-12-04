export interface NetworkOperationLogEntry {
  timestamp: string;
  operation: string;
  modelId?: string;
  outcome: string;
  durationMs: number;
  countedTowardInferenceBudget: boolean;
  projectedMaxCostMyr?: number | null;
  estimatedCostMyr?: number | null;
  potentialChargeableCostMyr?: number | null;
}

export interface PreflightImageCheck {
  byteLength: number;
  widthPx: number;
  heightPx: number;
  /** Conservative worst-case cost (MYR) projected BEFORE dispatching the request. */
  projectedMaxRequestCostMyr?: number;
}

export interface BudgetGuardInitialState {
  priorAttemptedRequests?: number;
  priorEstimatedSpendMyr?: number;
  priorPotentialChargeableReserveMyr?: number;
  maxEstimatedSpendMyr?: number;
}

export class RequestBudgetGuard {
  private readonly priorAttempted: number;
  private readonly priorSpendMyr: number;
  private readonly priorReserveMyr: number;
  private sessionAttempted = 0;
  private sessionSucceeded = 0;
  private sessionFailed = 0;
  private sessionEstimatedSpendMyr = 0;
  private sessionPotentialChargeableReserveMyr = 0;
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
    this.priorReserveMyr = Math.max(0, initial?.priorPotentialChargeableReserveMyr ?? 0);
    this.maxEstimatedSpendMyr = initial?.maxEstimatedSpendMyr ?? 5.0;

    if (this.getCumulativeCommittedSpendMyr() >= this.maxEstimatedSpendMyr) {
      this.halted = true;
      this.haltCategory = "spend-cap";
      this.stopReason = `Persisted conservative committed spend (RM${this.getCumulativeCommittedSpendMyr().toFixed(4)}) already reached RM${this.maxEstimatedSpendMyr.toFixed(2)} experimental budget.`;
    }
  }

  public getCumulativeAttempted(): number {
    return this.priorAttempted + this.sessionAttempted;
  }

  public getCumulativeEstimatedSpendMyr(): number {
    return Number((this.priorSpendMyr + this.sessionEstimatedSpendMyr).toFixed(6));
  }

  public getCumulativePotentialChargeableReserveMyr(): number {
    return Number((this.priorReserveMyr + this.sessionPotentialChargeableReserveMyr).toFixed(6));
  }

  /** Sum of measured spend + conservative chargeable reserves for failed/interrupted unknown-usage calls. */
  public getCumulativeCommittedSpendMyr(): number {
    return Number(
      (this.getCumulativeEstimatedSpendMyr() + this.getCumulativePotentialChargeableReserveMyr()).toFixed(6)
    );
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
    const committed = this.getCumulativeCommittedSpendMyr();
    const projectedNext = Math.max(0, img.projectedMaxRequestCostMyr ?? 0);
    if (committed + projectedNext > this.maxEstimatedSpendMyr) {
      this.halted = true;
      this.haltCategory = "spend-cap";
      this.stopReason =
        `Pre-dispatch spend cap exceeded: committed RM${committed.toFixed(4)} + projected max next request ` +
        `RM${projectedNext.toFixed(4)} = RM${(committed + projectedNext).toFixed(4)} > cap RM${this.maxEstimatedSpendMyr.toFixed(2)}.`;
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
  public beginAttempt(projectedMaxRequestCostMyr = 0): void {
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
    const committed = this.getCumulativeCommittedSpendMyr();
    if (committed + Math.max(0, projectedMaxRequestCostMyr) > this.maxEstimatedSpendMyr) {
      this.halted = true;
      this.haltCategory = "spend-cap";
      this.stopReason =
        `Pre-dispatch spend cap exceeded: committed RM${committed.toFixed(4)} + projected RM${projectedMaxRequestCostMyr.toFixed(4)} > RM${this.maxEstimatedSpendMyr.toFixed(2)}.`;
      throw new Error(this.stopReason);
    }
    this.inFlight = true;
    this.sessionAttempted += 1;
  }

  public finishAttempt(
    succeeded: boolean,
    quotaOrBillingError?: string | null,
    actualEstimatedCostMyr?: number | null,
    potentialChargeableReserveMyr?: number | null
  ): void {
    this.inFlight = false;
    if (succeeded) {
      this.sessionSucceeded += 1;
    } else {
      this.sessionFailed += 1;
    }
    if (
      actualEstimatedCostMyr !== null &&
      actualEstimatedCostMyr !== undefined &&
      Number.isFinite(actualEstimatedCostMyr)
    ) {
      this.sessionEstimatedSpendMyr += Math.max(0, actualEstimatedCostMyr);
    } else if (
      potentialChargeableReserveMyr !== null &&
      potentialChargeableReserveMyr !== undefined &&
      Number.isFinite(potentialChargeableReserveMyr)
    ) {
      this.sessionPotentialChargeableReserveMyr += Math.max(0, potentialChargeableReserveMyr);
    }
    if (quotaOrBillingError) {
      this.halted = true;
      this.haltCategory = "quota-or-billing";
      this.stopReason = quotaOrBillingError;
    } else if (this.getCumulativeCommittedSpendMyr() >= this.maxEstimatedSpendMyr) {
      this.halted = true;
      this.haltCategory = "spend-cap";
      this.stopReason = `Experimental spend cap reached (committed RM${this.getCumulativeCommittedSpendMyr().toFixed(4)} >= RM${this.maxEstimatedSpendMyr.toFixed(2)}).`;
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
    const cumulativeMeasured = this.getCumulativeEstimatedSpendMyr();
    const cumulativeReserve = this.getCumulativePotentialChargeableReserveMyr();
    const cumulativeCommitted = this.getCumulativeCommittedSpendMyr();
    const inferenceOps = this.networkLog.filter((o) => o.countedTowardInferenceBudget);
    const nonInferenceOps = this.networkLog.filter((o) => !o.countedTowardInferenceBudget);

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
      priorPotentialChargeableReserveMyr: Number(this.priorReserveMyr.toFixed(6)),
      sessionEstimatedSpendMyr: Number(this.sessionEstimatedSpendMyr.toFixed(6)),
      sessionPotentialChargeableReserveMyr: Number(this.sessionPotentialChargeableReserveMyr.toFixed(6)),
      cumulativeEstimatedSpendMyr: cumulativeMeasured,
      cumulativePotentialChargeableReserveMyr: cumulativeReserve,
      cumulativeCommittedSpendMyr: cumulativeCommitted,
      remainingEstimatedSpendMyr: Number(Math.max(0, this.maxEstimatedSpendMyr - cumulativeCommitted).toFixed(6)),
      stoppedDueToQuotaOrBilling: this.haltCategory === "quota-or-billing",
      stoppedDueToSpendCap: this.haltCategory === "spend-cap",
      stopReason: this.stopReason,
      inferenceNetworkCallCount: inferenceOps.length,
      nonInferenceNetworkCallCount: nonInferenceOps.length,
      inferenceNetworkOperations: inferenceOps,
      nonInferenceNetworkOperations: nonInferenceOps,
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
