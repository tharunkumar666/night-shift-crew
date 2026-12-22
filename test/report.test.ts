import { describe, expect, it } from 'vitest';
import { renderReport, type NightRunState } from '../src/report.js';

const state: NightRunState = {
  version: 1,
  date: '2026-01-02',
  startedAt: '2026-01-02T00:00:00.000Z',
  finishedAt: '2026-01-02T06:30:00.000Z',
  cleanExit: true,
  stopReason: 'deadline reached',
  tirionRuns: 2,
  waitingMs: 1_200_000,
  crashes: [{ detectedAt: '2026-01-02T02:00:00.000Z', runId: 'issue-2:try-1' }],
  jobs: [
    {
      issueKey: 'issue-1',
      path: 'src/a.ts',
      result: {
        status: 'ready', reasons: [], rejectedBy: undefined, commitSha: 'abc123',
        pullRequest: { number: 7, url: 'https://example.test/pr/7', isDraft: false },
      },
    },
    {
      issueKey: 'issue-2', path: 'src/b.ts',
      result: { status: 'dropped', reasons: ['tests failed'], rejectedBy: 'test', commitSha: 'def456', pullRequest: undefined },
    },
  ],
};

describe('morning report', () => {
  it('lists ready proof, dropped reasons, recovery, timing, and job totals', () => {
    const report = renderReport(state);

    expect(report).toContain('[Open PR](https://example.test/pr/7)');
    expect(report).toContain('tests passed; issue confirmed locally; SonarQube quality gate passed for the exact commit');
    expect(report).toContain('issue-2: tests failed');
    expect(report).toContain('work resumed from issue-2:try-1');
    expect(report).toContain('Hours run: 6.50 hours');
    expect(report).toContain('Time spent waiting: 20.0 minutes');
    expect(report).toContain('Jobs tried: 2; passed: 1; failed: 1');
  });

  it('names the rule and file, links the draft PR and keeps long reasons to one short line', () => {
    const report = renderReport({ ...state, jobs: [{
      issueKey: 'k', path: 'src/a.ts', rule: 'javascript:S930',
      result: {
        status: 'dropped', reasons: [`line one\n${'x'.repeat(5_000)}`], rejectedBy: 'test', commitSha: undefined,
        pullRequest: { number: 7, url: 'https://example.test/pr/7', isDraft: true },
      },
    }] });
    expect(report).toContain('- javascript:S930 in src/a.ts (k): line one x');
    expect(report).toContain('… ([draft PR](https://example.test/pr/7))');
    expect(report.length).toBeLessThan(1_500);
  });

  it('redacts secrets and honestly reports an interrupted empty run', () => {
    const { finishedAt: _finishedAt, stopReason: _stopReason, ...openState } = state;
    const report = renderReport({
      ...openState,
      cleanExit: false,
      jobs: [],
      crashes: [{ detectedAt: 'now', error: 'failed with secret-value' }],
    }, new Date('2026-01-02T01:00:00.000Z'), ['secret-value']);

    expect(report).not.toContain('secret-value');
    expect(report).toContain('[REDACTED]');
    expect(report).toContain('Jobs tried: 0; passed: 0; failed: 0');
    expect(report).toContain('run still in progress or interrupted');
  });

  it('renders missing evidence and reason fallbacks without inventing proof', () => {
    const { stopReason: _stopReason, ...withoutStopReason } = state;
    const report = renderReport({
      ...withoutStopReason,
      jobs: [
        {
          issueKey: 'missing-pr', path: 'src/a.ts',
          result: { status: 'ready', reasons: [], rejectedBy: undefined, commitSha: undefined, pullRequest: undefined },
        },
        {
          issueKey: 'rejected', path: 'src/b.ts',
          result: { status: 'dropped', reasons: [], rejectedBy: 'test', commitSha: undefined, pullRequest: undefined },
        },
        {
          issueKey: 'deferred', path: 'src/c.ts',
          result: { status: 'deferred', reasons: [], rejectedBy: undefined, commitSha: undefined, pullRequest: undefined },
        },
      ],
    });

    expect(report).toContain('PR URL unavailable');
    expect(report).toContain('commit `unknown`');
    expect(report).toContain('rejected: test');
    expect(report).toContain('deferred (deferred): deferred');
    expect(report).toContain('Stopped: completed');
  });
});
