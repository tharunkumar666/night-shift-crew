import { describe, expect, it, vi } from 'vitest';
import { SonarClient, SonarHttpError } from '../src/sonar.js';

const commit = '0123456789abcdef0123456789abcdef01234567';
const analysis = { key: 'analysis-1', revision: commit };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeClient(fetchMock: ReturnType<typeof vi.fn>, token: string | undefined = 'sonar-test-secret'): SonarClient {
  return new SonarClient({
    hostUrl: 'https://sonar.example.test/sonar/',
    token,
    fetch: fetchMock as unknown as typeof globalThis.fetch,
  });
}

describe('SonarClient issue search', () => {
  it('reads all pages and sends filters without putting credentials in the URL', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ issues: [{ key: 'one', rule: 'rule:1', component: 'a' }], paging: { total: 2 } }))
      .mockResolvedValueOnce(jsonResponse({ issues: [{ key: 'two', rule: 'rule:2', component: 'b' }], paging: { total: 2 } }));
    const client = makeClient(fetchMock);

    const issues = await client.searchIssues({ projectKey: 'project', rules: ['rule:1'], severities: ['MAJOR'] });

    expect(issues.map((issue) => issue.key)).toEqual(['one', 'two']);
    const firstUrl = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(firstUrl.pathname).toBe('/sonar/api/issues/search');
    expect(firstUrl.searchParams.get('componentKeys')).toBe('project');
    expect(firstUrl.searchParams.get('rules')).toBe('rule:1');
    expect(firstUrl.searchParams.get('severities')).toBe('MAJOR');
    expect(firstUrl.searchParams.get('p')).toBe('1');
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain('p=2');
    expect(firstUrl.toString()).not.toContain('sonar-test-secret');
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({ Accept: 'application/json' });
  });

  it('handles an empty response and omits authorization without a token', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(jsonResponse({ issues: [] }));
    const client = makeClient(fetchMock, '');
    expect(await client.searchIssues({ projectKey: 'project' })).toEqual([]);
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({ Accept: 'application/json' });
  });

  it('does not page beyond the SonarQube result window', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(() => Promise.resolve(jsonResponse({
      issues: [{ key: 'one', rule: 'rule:1', component: 'a' }],
      paging: { total: 10_001 },
    })));
    await expect(makeClient(fetchMock).searchIssues({ projectKey: 'project' }))
      .rejects.toThrow(/10,000-result/);
    expect(fetchMock).toHaveBeenCalledTimes(20);
  });
});

describe('SonarClient commit quality gates', () => {
  it('passes only an OK gate tied to the exact requested commit and analysis', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ analyses: [{ key: 'old', revision: 'old-commit' }, analysis] }))
      .mockResolvedValueOnce(jsonResponse({
        projectStatus: { status: 'OK', analysisId: 'analysis-1', revision: commit, conditions: [{ status: 'OK' }] },
      }));

    const result = await makeClient(fetchMock).qualityGateForCommit({ projectKey: 'project', commit, pullRequest: '7' });

    expect(result).toEqual({
      status: 'passed', commit, analysisId: 'analysis-1', conditions: [{ status: 'OK' }],
    });
    const gateUrl = new URL(String(fetchMock.mock.calls[1]?.[0]));
    expect(gateUrl.searchParams.get('analysisId')).toBe('analysis-1');
    expect(new URL(String(fetchMock.mock.calls[0]?.[0])).searchParams.get('pullRequest')).toBe('7');
  });

  it.each([{ requested: 'old-commit' }, { requested: commit.slice(0, 12) }])('ignores a result for $requested', async ({ requested }) => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(jsonResponse({ analyses: [analysis] }));
    const result = await makeClient(fetchMock).qualityGateForCommit({ projectKey: 'project', commit: requested });
    expect(result).toEqual({ status: 'no-answer', commit: requested, analysisId: undefined, reason: 'not-found' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('finds an exact commit on a later analysis page', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ analyses: [{ key: 'old', revision: 'old' }], paging: { total: 2 } }))
      .mockResolvedValueOnce(jsonResponse({ analyses: [analysis], paging: { total: 2 } }))
      .mockResolvedValueOnce(jsonResponse({ projectStatus: { status: 'OK' } }));
    expect((await makeClient(fetchMock).qualityGateForCommit({ projectKey: 'project', commit })).status).toBe('passed');
  });

  it.each([
    { body: {}, reason: 'not-ready' },
    { body: { projectStatus: { status: 'PENDING' } }, reason: 'not-ready' },
    { body: { projectStatus: { status: 'OK', revision: 'different' } }, reason: 'commit-mismatch' },
    { body: { projectStatus: { status: 'OK', analysisId: 'different' } }, reason: 'analysis-mismatch' },
  ])('returns no answer for a non-matching or unfinished gate', async ({ body, reason }) => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ analyses: [analysis] }))
      .mockResolvedValueOnce(jsonResponse(body));
    const result = await makeClient(fetchMock).qualityGateForCommit({ projectKey: 'project', commit });
    expect(result).toMatchObject({ status: 'no-answer', reason, analysisId: 'analysis-1' });
  });

  it.each(['ERROR', 'WARN'])('returns a failed gate for %s without treating it as a pass', async (status) => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ analyses: [analysis] }))
      .mockResolvedValueOnce(jsonResponse({ projectStatus: { status, conditions: [{ status }] } }));
    expect(await makeClient(fetchMock).qualityGateForCommit({ projectKey: 'project', commit })).toEqual({
      status: 'failed', commit, analysisId: 'analysis-1', gateStatus: status, conditions: [{ status }],
    });
  });
});
