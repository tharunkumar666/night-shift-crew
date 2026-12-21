export type WaitReason = 'usage-limit' | 'outage';

export interface WaitDecision {
  readonly reason: WaitReason;
  readonly scope: string;
  readonly waitNumber: number;
  readonly delayMs: number;
}

export type Sleep = (delayMs: number) => Promise<void>;

const USAGE_LIMIT_DELAYS = [5, 10, 20, 40].map((minutes) => minutes * 60_000);
const OUTAGE_DELAYS = [1, 5, 10, 20, 40].map((minutes) => minutes * 60_000);
const REPEATED_DELAY = 60 * 60_000;

/** previousWaits is zero-based; completed waits never consume a job attempt. */
export function retryDelayMs(reason: WaitReason, previousWaits: number): number {
  if (!Number.isInteger(previousWaits) || previousWaits < 0) {
    throw new Error('previousWaits must be a non-negative integer.');
  }

  const delays = reason === 'usage-limit' ? USAGE_LIMIT_DELAYS : OUTAGE_DELAYS;
  return delays[previousWaits] ?? REPEATED_DELAY;
}

export interface WaitOptions {
  readonly scope?: string;
  readonly sleep?: Sleep;
  readonly onWait?: (decision: WaitDecision) => void | Promise<void>;
}

const defaultSleep: Sleep = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs));

/** Tracks waits independently from job attempts and accumulates time for the morning report. */
export class WaitingPolicy {
  readonly #waits = new Map<string, number>();
  #totalWaitMs = 0;

  get totalWaitMs(): number {
    return this.#totalWaitMs;
  }

  waitCount(scope = 'global'): number {
    return this.#waits.get(scope) ?? 0;
  }

  next(reason: WaitReason, scope = 'global'): WaitDecision {
    const previousWaits = this.waitCount(scope);
    const decision: WaitDecision = {
      reason,
      scope,
      waitNumber: previousWaits + 1,
      delayMs: retryDelayMs(reason, previousWaits),
    };
    this.#waits.set(scope, previousWaits + 1);
    return decision;
  }

  async wait(reason: WaitReason, options: WaitOptions = {}): Promise<WaitDecision> {
    const scope = options.scope ?? 'global';
    const decision = this.next(reason, scope);
    await options.onWait?.(decision);
    await (options.sleep ?? defaultSleep)(decision.delayMs);
    this.#totalWaitMs += decision.delayMs;
    return decision;
  }

  reset(scope?: string): void {
    if (scope === undefined) {
      this.#waits.clear();
    } else {
      this.#waits.delete(scope);
    }
  }
}
