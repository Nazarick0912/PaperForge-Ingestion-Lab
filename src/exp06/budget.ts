export interface NetworkOperationLogEntry {
  timestamp: string;
  operation: string;
  modelId?: string;
  outcome: string;
  durationMs: number;
  countedTowardInferenceBudget: boolean;
}

export interface PreflightImageCheck {
  byteLength: number;
  widthPx: number;
  heightPx: number;
}

export class RequestBudgetGuard {
  private attempted = 0;
  private succeeded = 0;
  private failed = 0;
  private quotaOrBillingStopped = false;
  private stopReason: string | null = null;
  private inFlight = false;
  private readonly networkLog: NetworkOperationLogEntry[] = [];

  constructor(
    public readonly maxRequests: number,
    public readonly maxImageBytes: number,
    public readonly maxImagePixels: number
  ) {}

  public checkPreflight(img: PreflightImageCheck): { ok: boolean; reason?: string } {
    if (this.inFlight) {
      return { ok: false, reason: "Concurrent inference rejected: EXP-06 requires strict sequential execution." };
    }
    if (this.quotaOrBillingStopped) {
      return {
        ok: false,
        reason: `Live execution halted due to prior quota/billing error: ${this.stopReason ?? "unknown"}`,
      };
    }
    if (this.attempted >= this.maxRequests) {
      return {
        ok: false,
        reason: `Request budget exhausted (${this.attempted}/${this.maxRequests} attempts used).`,
      };
    }
    if (img.byteLength <= 0) {
      return { ok: false, reason: "Input image is empty (0 bytes)." };
    }
    if (img.byteLength > this.maxImageBytes) {
      return {
        ok: false,
        reason: `Input image exceeds preflight byte limit (${img.byteLength} > ${this.maxImageBytes} bytes).`,
      };
    }
    const pixels = img.widthPx * img.heightPx;
    if (pixels <= 0 || pixels > this.maxImagePixels) {
      return {
        ok: false,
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
    if (this.quotaOrBillingStopped) {
      throw new Error(`Budget halted due to quota/billing error: ${this.stopReason}`);
    }
    if (this.attempted >= this.maxRequests) {
      throw new Error(`Request budget exhausted (${this.attempted}/${this.maxRequests}).`);
    }
    this.inFlight = true;
    this.attempted += 1;
  }

  public finishAttempt(succeeded: boolean, quotaOrBillingError?: string | null): void {
    this.inFlight = false;
    if (succeeded) {
      this.succeeded += 1;
    } else {
      this.failed += 1;
    }
    if (quotaOrBillingError) {
      this.quotaOrBillingStopped = true;
      this.stopReason = quotaOrBillingError;
    }
  }

  public logNetworkOperation(entry: NetworkOperationLogEntry): void {
    this.networkLog.push(entry);
  }

  public isHalted(): boolean {
    return this.quotaOrBillingStopped;
  }

  public getStopReason(): string | null {
    return this.stopReason;
  }

  public getSummary() {
    return {
      maxRequests: this.maxRequests,
      attemptedRequests: this.attempted,
      succeededRequests: this.succeeded,
      failedRequests: this.failed,
      remainingRequests: Math.max(0, this.maxRequests - this.attempted),
      stoppedDueToQuotaOrBilling: this.quotaOrBillingStopped,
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
    lower.includes("payment required")
  ) {
    return msg;
  }
  return null;
}
