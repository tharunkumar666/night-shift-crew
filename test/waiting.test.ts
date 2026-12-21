import { describe, expect, it, vi } from 'vitest';
import { WaitingPolicy, retryDelayMs } from '../src/waiting.js';

const minutes = (value: number) => value * 60_000;

describe('retryDelayMs', () => {
  it('uses the usage-limit schedule and then waits hourly', () => {
    expect([0, 1, 2, 3, 4, 8].map((wait) => retryDelayMs('usage-limit', wait))).toEqual([
      minutes(5), minutes(10), minutes(20), minutes(40), minutes(60), minutes(60),
    ]);
  });

  it('uses the outage schedule with an initial one-minute wait', () => {
    expect([0, 1, 2, 3, 4, 5, 9].map((wait) => retryDelayMs('outage', wait))).toEqual([
      minutes(1), minutes(5), minutes(10), minutes(20), minutes(40), minutes(60), minutes(60),
    ]);
  });

  it.each([-1, 0.5, Number.NaN])('rejects invalid wait count %s', (count) => {
    expect(() => retryDelayMs('outage', count)).toThrow(/non-negative integer/);
  });
});

describe('WaitingPolicy', () => {
  it('tracks scopes independently and resets one or all scopes', () => {
    const policy = new WaitingPolicy();
    expect(policy.next('outage', 'job-a').delayMs).toBe(minutes(1));
    expect(policy.next('usage-limit', 'job-a').delayMs).toBe(minutes(10));
    expect(policy.next('outage', 'job-b').delayMs).toBe(minutes(1));

    policy.reset('job-a');
    expect(policy.waitCount('job-a')).toBe(0);
    expect(policy.waitCount('job-b')).toBe(1);
    policy.reset();
    expect(policy.waitCount('job-b')).toBe(0);
  });

  it('reports every wait, sleeps for the full delay, and accumulates report time', async () => {
    const policy = new WaitingPolicy();
    const sleep = vi.fn().mockResolvedValue(undefined);
    const onWait = vi.fn();

    const first = await policy.wait('outage', { scope: 'network', sleep, onWait });
    const second = await policy.wait('outage', { scope: 'network', sleep });

    expect(first).toEqual({ reason: 'outage', scope: 'network', waitNumber: 1, delayMs: minutes(1) });
    expect(second.delayMs).toBe(minutes(5));
    expect(onWait).toHaveBeenCalledWith(first);
    expect(sleep.mock.calls).toEqual([[minutes(1)], [minutes(5)]]);
    expect(policy.totalWaitMs).toBe(minutes(6));
  });

  it('does not count a rejected sleep as elapsed waiting time', async () => {
    const policy = new WaitingPolicy();
    await expect(policy.wait('outage', { sleep: () => Promise.reject(new Error('interrupted')) }))
      .rejects.toThrow('interrupted');
    expect(policy.totalWaitMs).toBe(0);
    expect(policy.waitCount()).toBe(1);
  });
});
