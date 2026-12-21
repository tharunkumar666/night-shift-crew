import { describe, expect, it, vi } from 'vitest';
import { SonarClient } from '../src/sonar.js';

const commit = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function makeClient(fetchMock: ReturnType<typeof vi.fn>): SonarClient {
  return new SonarClient({
    hostUrl: 'https://sonar.example.test',
    token: 'sonar-test-secret',
    fetch: fetchMock as unknown as typeof globalThis.fetch,
  });
}

describe('review SonarQube regressions', () => {
  it('uses bearer authentication for SonarQube Cloud', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(JSON.stringify({ issues: [] })),
    );

    await makeClient(fetchMock).searchIssues({ projectKey: 'project' });

    expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({
      Accept: 'application/json',
      Authorization: 'Bearer sonar-test-secret',
    });
  });

  it('aborts a stalled request after 30 seconds', async () => {
    vi.useFakeTimers();
    try {
      let requestSignal: AbortSignal | null | undefined;
      const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation((_input, init) => {
        requestSignal = init?.signal;
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      });
      const request = makeClient(fetchMock).searchIssues({ projectKey: 'project' });
      const rejection = expect(request).rejects.toThrow(/timed out after 30 seconds/);

      await vi.advanceTimersByTimeAsync(30_000);

      await rejection;
      expect(requestSignal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts request duration toward the gate deadline', async () => {
    let clock = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(() => {
      clock += 1500;
      return Promise.resolve(new Response(JSON.stringify({ analyses: [] })));
    });
    const sleep = vi.fn();

    const result = await makeClient(fetchMock).waitForQualityGate({
      projectKey: 'project',
      commit,
      timeoutMs: 1000,
      pollIntervalMs: 100,
      now: () => clock,
      sleep,
    });

    expect(result).toEqual({
      status: 'no-answer',
      commit,
      analysisId: undefined,
      reason: 'timeout',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});
