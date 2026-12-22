import type { JobResult } from './job.js';
import { redactText } from './log.js';
import { atomicWriteFile } from './store.js';

export interface NightJobRecord {
  readonly issueKey: string;
  readonly path: string;
  readonly rule?: string;
  readonly result: JobResult;
}

export interface CrashRecord {
  readonly detectedAt: string;
  readonly runId?: string;
  readonly error?: string;
}

export interface NightRunState {
  readonly version: 1;
  readonly date: string;
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly cleanExit: boolean;
  readonly stopReason?: string;
  readonly tirionRuns: number;
  readonly waitingMs: number;
  readonly costUsd?: number;
  readonly jobs: readonly NightJobRecord[];
  readonly crashes: readonly CrashRecord[];
}

function duration(milliseconds: number): string {
  const minutes = Math.max(0, milliseconds) / 60_000;
  return minutes >= 60 ? `${(minutes / 60).toFixed(2)} hours` : `${minutes.toFixed(1)} minutes`;
}

function reason(result: JobResult): string {
  const text = result.reasons.join('; ') || result.rejectedBy || result.status;
  const oneLine = text.replaceAll(/\s+/g, ' ');
  const draft = result.pullRequest === undefined ? '' : ` ([draft PR](${result.pullRequest.url}))`;
  return (oneLine.length > 400 ? `${oneLine.slice(0, 400)}…` : oneLine) + draft;
}

function name(job: NightJobRecord): string {
  return job.rule === undefined ? job.issueKey : `${job.rule} in ${job.path} (${job.issueKey})`;
}

export function renderReport(
  state: NightRunState,
  now: Date = new Date(),
  secrets: Iterable<string> = [],
): string {
  const end = state.finishedAt === undefined ? now : new Date(state.finishedAt);
  const elapsedMs = Math.max(0, end.getTime() - new Date(state.startedAt).getTime());
  const ready = state.jobs.filter((job) => job.result.status === 'ready');
  const dropped = state.jobs.filter((job) => job.result.status === 'dropped');
  const incomplete = state.jobs.filter((job) => !['ready', 'dropped'].includes(job.result.status));
  const lines = [
    '# Night Shift Crew report',
    '',
    `- Run date: ${state.date}`,
    `- Hours run: ${duration(elapsedMs)}`,
    `- Time spent waiting: ${duration(state.waitingMs)}`,
    `- Jobs tried: ${state.jobs.length}; passed: ${ready.length}; failed: ${state.jobs.length - ready.length}`,
    `- Tirion runs: ${state.tirionRuns}; estimated Tirion cost: $${(state.costUsd ?? 0).toFixed(2)}`,
    `- Stopped: ${state.stopReason ?? (state.cleanExit ? 'completed' : 'run still in progress or interrupted')}`,
    '',
    '## PRs ready for review',
    '',
  ];
  if (ready.length === 0) lines.push('None.');
  for (const job of ready) {
    const url = job.result.pullRequest?.url;
    lines.push(
      `- ${name(job)}: ${url === undefined ? 'PR URL unavailable' : `[Open PR](${url})`} — ` +
      `commit \`${job.result.commitSha ?? 'unknown'}\`; tests passed; issue confirmed locally; ` +
      'SonarQube quality gate passed for the exact commit; final review returned no objection.',
    );
  }
  lines.push('', '## Dropped fixes', '');
  if (dropped.length === 0) lines.push('None.');
  for (const job of dropped) lines.push(`- ${name(job)}: ${reason(job.result)}`);
  lines.push('', '## Not ready', '');
  if (incomplete.length === 0) lines.push('None.');
  for (const job of incomplete) lines.push(`- ${name(job)} (${job.result.status}): ${reason(job.result)}`);
  lines.push('', '## Crashes and recovery', '');
  if (state.crashes.length === 0) lines.push('None.');
  for (const crash of state.crashes) {
    const detail = crash.error ?? (crash.runId === undefined
      ? 'no unfinished checkpoint required resumption'
      : `work resumed from ${crash.runId}`);
    lines.push(`- ${crash.detectedAt}: ${detail}`);
  }
  lines.push('');
  return redactText(lines.join('\n'), secrets);
}

export async function writeNightReport(
  runDirectory: string,
  state: NightRunState,
  secrets: Iterable<string> = [],
): Promise<void> {
  await atomicWriteFile(`${runDirectory}/report.md`, renderReport(state, new Date(), secrets));
}
