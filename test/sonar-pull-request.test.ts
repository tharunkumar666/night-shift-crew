import { describe, expect, it, vi } from 'vitest';
import { SonarClient } from '../src/sonar.js';

const commit = 'cccccccccccccccccccccccccccccccccccccccc';
const replacementCommit = 'dddddddddddddddddddddddddddddddddddddddd';

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body));
}

function makeClient(fetchMock: ReturnType<typeof vi.fn>): SonarClient {
  return new SonarClient({
    hostUrl: 'https://sonarqube.us',
    token: 'sonar-test-secret',
    fetch: fetchMock as unknown as typeof globalThis.fetch,
  });
}

function requestPaths(fetchMock: ReturnType<typeof vi.fn>): string[] {
  return fetchMock.mock.calls.map(([input]) => new URL(String(input)).pathname);
}

describe('SonarClient pull request quality gates', () => {
  it('passes a matching pull request commit after confirming it again', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ pullRequests: [{ key: '7', commit: { sha: commit } }] }))
      .mockResolvedValueOnce(jsonResponse({ projectStatus: { status: 'OK', conditions: [{ status: 'OK' }] } }))
      .mockResolvedValueOnce(jsonResponse({ pullRequests: [{ key: '7', commit: { sha: commit } }] }));

    const result = await makeClient(fetchMock).qualityGateForCommit({
      projectKey: 'project', commit, pullRequest: '7',
    });

    expect(result).toEqual({
      status: 'passed', commit, analysisId: undefined, conditions: [{ status: 'OK' }],
    });
    expect(requestPaths(fetchMock)).toEqual([
      '/api/project_pull_requests/list',
      '/api/qualitygates/project_status',
      '/api/project_pull_requests/list',
    ]);
    const listUrl = new URL(String(fetchMock.mock.calls[0]?.[0]));
    const gateUrl = new URL(String(fetchMock.mock.calls[1]?.[0]));
    expect(listUrl.searchParams.get('project')).toBe('project');
    expect(gateUrl.searchParams.get('projectKey')).toBe('project');
    expect(gateUrl.searchParams.get('pullRequest')).toBe('7');
    expect(gateUrl.searchParams.has('analysisId')).toBe(false);
  });

  it('returns no-answer for an old pull request commit without reading a gate', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      jsonResponse({ pullRequests: [{ key: '7', commit: { sha: replacementCommit } }] }),
    );

    const result = await makeClient(fetchMock).qualityGateForCommit({
      projectKey: 'project', commit, pullRequest: '7',
    });

    expect(result).toEqual({
      status: 'no-answer', commit, analysisId: undefined, reason: 'commit-mismatch',
    });
    expect(requestPaths(fetchMock)).toEqual(['/api/project_pull_requests/list']);
  });

  it('returns no-answer when the pull request is missing', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      jsonResponse({ pullRequests: [{ key: '8', commit: { sha: commit } }] }),
    );

    const result = await makeClient(fetchMock).qualityGateForCommit({
      projectKey: 'project', commit, pullRequest: '7',
    });

    expect(result).toEqual({
      status: 'no-answer', commit, analysisId: undefined, reason: 'not-found',
    });
    expect(requestPaths(fetchMock)).toEqual(['/api/project_pull_requests/list']);
  });

  it('returns no-answer when the pull request commit changes between gate checks', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ pullRequests: [{ key: '7', commit: { sha: commit } }] }))
      .mockResolvedValueOnce(jsonResponse({ projectStatus: { status: 'OK' } }))
      .mockResolvedValueOnce(jsonResponse({ pullRequests: [{ key: '7', commit: { sha: replacementCommit } }] }));

    const result = await makeClient(fetchMock).qualityGateForCommit({
      projectKey: 'project', commit, pullRequest: '7',
    });

    expect(result).toEqual({
      status: 'no-answer', commit, analysisId: undefined, reason: 'commit-mismatch',
    });
    expect(requestPaths(fetchMock)).toEqual([
      '/api/project_pull_requests/list',
      '/api/qualitygates/project_status',
      '/api/project_pull_requests/list',
    ]);
  });
});
