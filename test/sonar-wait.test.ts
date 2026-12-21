import { describe, expect, it, vi } from 'vitest';
import { SonarClient, SonarHttpError } from '../src/sonar.js';

const commit = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const analysis = { key: 'analysis-exact', revision: commit };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function makeClient(fetchMock: ReturnType<typeof vi.fn>): SonarClient {
  return new SonarClient({
    hostUrl: 'https://sonar.example.test',
    token: 'do-not-disclose-test-secret',
    fetch: fetchMock as unknown as typeof globalThis.fetch,
  });
}

describe('SonarClient gate waiting and failures', () => {
  it('returns an exact passing result immediately without sleeping', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ analyses: [analysis] }))
      .mockResolvedValueOnce(jsonResponse({ projectStatus: { status: 'OK' } }));
    const sleep = vi.fn();

    const result = await makeClient(fetchMock).waitForQualityGate({ projectKey: 'project', commit, sleep });

    expect(result.status).toBe('passed');
    expect(sleep).not.toHaveBeenCalled();
  });

  it('never turns a stale OK gate into a pass and times out honestly', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation((input) => {
      const path = new URL(String(input)).pathname;
      return Promise.resolve(path === '/api/project_analyses/search'
        ? jsonResponse({ analyses: [analysis] })
        : jsonResponse({ projectStatus: { status: 'OK', revision: 'another-commit' } }));
    });
    let clock = 0;
    const sleep = vi.fn().mockImplementation((delayMs: number) => {
      clock += delayMs;
      return Promise.resolve();
    });

    const result = await makeClient(fetchMock).waitForQualityGate({
      projectKey: 'project',
      commit,
      timeoutMs: 2500,
      pollIntervalMs: 1000,
      now: () => clock,
      sleep,
    });

    expect(result).toEqual({
      status: 'no-answer', commit, analysisId: 'analysis-exact', reason: 'timeout',
    });
    expect(sleep.mock.calls).toEqual([[1000], [1000], [500]]);
    expect(fetchMock).toHaveBeenCalledTimes(8);
  });

  it('checks once for a zero timeout but never sleeps', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(jsonResponse({ analyses: [] }));
    const sleep = vi.fn();
    const result = await makeClient(fetchMock).waitForQualityGate({
      projectKey: 'project', commit, timeoutMs: 0, pollIntervalMs: 0, sleep,
    });
    expect(result).toMatchObject({ status: 'no-answer', reason: 'timeout' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each([
    { timeoutMs: -1 },
    { timeoutMs: Number.POSITIVE_INFINITY },
    { pollIntervalMs: -1 },
    { pollIntervalMs: 0 },
  ])('rejects invalid wait timing %j', async (timing) => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    await expect(makeClient(fetchMock).waitForQualityGate({ projectKey: 'project', commit, ...timing }))
      .rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('surfaces HTTP status without exposing the credential or response body', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      jsonResponse({ error: 'do-not-disclose-test-secret' }, 401),
    );
    const promise = makeClient(fetchMock).qualityGateForCommit({ projectKey: 'project', commit });

    await expect(promise).rejects.toMatchObject({ name: 'SonarHttpError', status: 401 });
    await expect(promise).rejects.toThrow(SonarHttpError);
    await expect(promise).rejects.not.toThrow(/do-not-disclose-test-secret/);
  });
});
