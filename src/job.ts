import { stripVTControlCharacters } from 'node:util';
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  agentStep,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowStreamEvent,
  type JsonObject,
} from '@future-agi/omega-core';
import { excludedScoutPath, isHardRule, CrewAgents, parseReviewVerdict, recordHandoff, type ScoutBrief } from './agents.js';
import { buildChildEnv } from './child-env.js';
import { confirmRuleChange, type ConfirmationResult } from './confirm.js';
import { RunLogger } from './log.js';
import { runCommand } from './process.js';
import {
  commitChanges,
  defaultNpmProgram,
  markPullRequestReady,
  prepareWorktree,
  publish as publishRepository,
  type CommitResult,
  type PreparedWorktree,
  type PublishResult,
  type RepoOptions,
} from './repo.js';
import type { CommitGateResult, SonarClient } from './sonar.js';
import { Store } from './store.js';
import { runTirion, type TirionRunOptions, type TirionRunResult } from './tirion.js';
import { WaitingPolicy, retryDelayMs, type Sleep, type WaitReason } from './waiting.js';

const MAX_FINAL_CHECK_WAIT_MS = 20 * 60_000;

/** A refusal at any of these steps goes back to Tirion once, with the reasons. */
const RETRYABLE_STEPS = new Set(['fix', 'test', 'confirm', 'review', 'publish', 'gate', 'final']);

export class JobStoppedError extends Error {
  constructor() {
    super('Job stopped at a checkpoint boundary.');
    this.name = 'JobStoppedError';
  }
}

export const FIX_STEP_INSTRUCTIONS = 'Fix exactly this one SonarQube issue in this one file with the smallest change that keeps behaviour the same. Do not edit, create or delete any other file, add dependencies, run the tests (they are run for you afterwards), search the web, run git commit or git push, or open .env. Do not cause any new SonarQube issue. If previousRejectionReasons is not empty, address them.';

/** Reasons go to Tirion as a command-line argument, and Windows limits the whole command to 32,767 characters. */
const MAX_REASON_CHARS = 4_000;

const EVIDENCE = 'The target\'s tests pass. Sonar\'s own rule flagged this line before the change, does not flag it now, and found nothing new in the file.' +
  '\n\nUnified diff:\n{{nodes.fix.content.unified}}\n\nThe whole file after the change:\n{{nodes.fix.content.fileAfterChange}}\n\n';
export const REVIEW_INPUT = `Issue {{input.issue.ruleKey}}: {{input.issue.ruleMessage}}\n\n${EVIDENCE}Idempotency key: {{input.tryId}}:review. Return only the required JSON verdict.`;
export const FINAL_INPUT = `Final check for {{input.tryId}} on issue {{input.issue.ruleKey}}: {{input.issue.ruleMessage}}\n\nThe SonarQube quality gate passed for this exact commit. ${EVIDENCE}Idempotency key: {{input.tryId}}:final. Return only the required JSON verdict.`;

export interface JobTools {
  prepare(options: RepoOptions): Promise<PreparedWorktree>;
  fix(options: TirionRunOptions): Promise<TirionRunResult>;
  commit(options: RepoOptions): Promise<CommitResult>;
  diff(options: RepoOptions, worktree: string): Promise<DiffEvidence>;
  showBase(options: RepoOptions, path: string): Promise<string>;
  test(worktree: string): Promise<{ exitCode: number | null; output: string }>;
  confirm(rule: string, beforeFile: string, afterFile: string, issueLine: number, beforeContents: string): Promise<ConfirmationResult>;
  publish(options: RepoOptions): Promise<PublishResult>;
  gate(projectKey: string, commit: string, pullRequest: string): Promise<CommitGateResult>;
  ready(options: RepoOptions, pullRequestNumber: number): Promise<void>;
}

export interface JobOptions {
  readonly runtime: OmegaRuntime;
  readonly agents: CrewAgents;
  readonly store: Store;
  readonly logger: RunLogger;
  readonly repo: RepoOptions;
  readonly tirion: Omit<TirionRunOptions, 'worktree' | 'prompt'>;
  /** Used for hard rules, and for the second try of any fix. */
  readonly strongModel?: string;
  readonly sonar: SonarClient;
  readonly projectKey: string;
  readonly pullRequest?: string;
  readonly tools?: Partial<JobTools>;
  readonly waiting?: WaitingPolicy;
  readonly sleep?: Sleep;
  readonly maxTotalWaitMs?: number;
  readonly gate?: { readonly timeoutMs: number; readonly pollIntervalMs: number };
  readonly shouldStop?: () => boolean;
}

export type JobStatus = 'ready' | 'dropped' | 'final-check-not-done' | 'retry' | 'deferred';

export interface JobResult {
  readonly status: JobStatus;
  readonly reasons: readonly string[];
  readonly rejectedBy: string | undefined;
  readonly pullRequest: PublishResult['pullRequest'] | undefined;
  readonly commitSha: string | undefined;
}

export interface DiffFile extends JsonObject {
  readonly path: string;
  readonly status: string;
  readonly added: number;
  readonly deleted: number;
  readonly unified: string;
  /** The whole file after the change. Without it a reviewer has to guess about code outside the diff. */
  readonly after?: string;
}

export interface DiffEvidence {
  readonly files: DiffFile[];
  readonly changedLines: number;
}

interface StepOutcome extends JsonObject {
  readonly step: string;
  readonly accepted: boolean;
  readonly reasons: string[];
}

interface TryState {
  worktree: string | undefined;
  commitSha: string | undefined;
  pullRequest: PublishResult['pullRequest'] | undefined;
  lastStep: string;
  outcome: StepOutcome | undefined;
  baseBranch: string;
  diff: DiffFile[] | undefined;
}

async function gitText(options: RepoOptions, cwd: string, args: readonly string[]): Promise<string> {
  const result = await runCommand({ executable: 'git' }, [
    '-c', 'core.autocrlf=false', '-c', 'core.eol=lf', '-C', cwd, ...args,
  ], {
    env: {
      ...buildChildEnv('test', options.environment),
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      GH_PROMPT_DISABLED: '1',
    },
    timeoutMs: 120_000,
  });
  if (result.timedOut || result.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stdout}${result.stderr}`);
  }
  return result.stdout;
}

export async function diffEvidence(options: RepoOptions, worktree: string): Promise<DiffEvidence> {
  const base = options.baseBranch ?? 'master';
  // --no-renames keeps one path per record; a rename is then a delete plus an add, and both are refused.
  const statuses = await gitText(options, worktree, ['diff', '--no-renames', '--name-status', '-z', `${base}..HEAD`]);
  const numstats = await gitText(options, worktree, ['diff', '--no-renames', '--numstat', '-z', `${base}..HEAD`]);
  const counts = new Map<string, { added: number; deleted: number }>();
  for (const entry of numstats.split('\0').filter(Boolean)) {
    const [added, deleted, path] = entry.split('\t');
    if (path !== undefined) {
      counts.set(path, {
        added: added === '-' ? 0 : Number(added),
        deleted: deleted === '-' ? 0 : Number(deleted),
      });
    }
  }
  const files: DiffFile[] = [];
  // With -z, git separates the status from the path with NUL, not a tab: "M\0path\0".
  const fields = statuses.split('\0').filter(Boolean);
  if (fields.length % 2 !== 0) throw new Error('git returned an unreadable list of changed files.');
  for (let index = 0; index < fields.length; index += 2) {
    const status = fields[index]!;
    const path = fields[index + 1]!;
    const count = counts.get(path) ?? { added: 0, deleted: 0 };
    files.push({
      path,
      status,
      ...count,
      unified: await gitText(options, worktree, [
        'diff', '--unified=3', '--no-color', '--no-ext-diff', `${base}..HEAD`, '--', path,
      ]),
      ...(status === 'M' ? { after: await gitText(options, worktree, ['show', `HEAD:${path}`]) } : {}),
    });
  }
  return {
    files,
    changedLines: files.reduce((total, file) => total + file.added + file.deleted, 0),
  };
}

function defaultTools(options: JobOptions): JobTools {
  return {
    prepare: prepareWorktree,
    fix: runTirion,
    commit: commitChanges,
    diff: diffEvidence,
    showBase: async (repo, path) => await gitText(repo, repo.sourceRepo, [
      'show', `${repo.baseBranch ?? 'master'}:${path}`,
    ]),
    test: async (worktree) => {
      const result = await runCommand(defaultNpmProgram(), ['test'], {
        cwd: worktree,
        env: buildChildEnv('test', options.repo.environment),
        timeoutMs: 120_000,
      });
      return { exitCode: result.exitCode, output: `${result.stdout}${result.stderr}` };
    },
    confirm: async (rule, beforeFile, afterFile, issueLine, beforeContents) => await confirmRuleChange({
      rule,
      beforeFile,
      beforeContents,
      afterFile,
      issueLine,
      ...(options.repo.environment === undefined ? {} : { environment: options.repo.environment }),
    }),
    publish: publishRepository,
    gate: async (projectKey, commit, pullRequest) => await options.sonar.waitForQualityGate({
      projectKey,
      commit,
      pullRequest,
      ...options.gate,
    }),
    ready: markPullRequestReady,
  };
}

function tools(options: JobOptions): JobTools {
  return { ...defaultTools(options), ...options.tools };
}

function checkStopped(options: JobOptions): void {
  if (options.shouldStop?.() === true) throw new JobStoppedError();
}

function accepted(step: string): StepOutcome {
  return { step, accepted: true, reasons: [] };
}

function rejected(step: string, reasons: readonly string[]): StepOutcome {
  return { step, accepted: false, reasons: [...reasons] };
}

function codeSnippet(contents: string, line: number): string {
  const lines = contents.split(/\r?\n/);
  const start = Math.max(0, line - 3);
  const end = Math.min(lines.length, line + 2);
  return lines.slice(start, end).join('\n');
}

function diffSafetyReasons(diff: DiffEvidence): string[] {
  const reasons: string[] = [];
  if (diff.files.length === 0) reasons.push('Tirion changed no files');
  if (diff.files.length > 1) reasons.push('at most 1 file may change');
  if (diff.changedLines > 40) reasons.push('at most 40 changed lines are allowed');
  for (const file of diff.files) {
    if (file.status === 'A') reasons.push(`new file is not allowed: ${file.path}`);
    if (file.status === 'D') reasons.push(`deleted file is not allowed: ${file.path}`);
    if (excludedScoutPath(file.path)) reasons.push(`tests, docs and built files are not allowed: ${file.path}`);
    const hidesIssue = file.unified.split('\n').some((line) =>
      line.startsWith('+') && /NOSONAR|eslint-disable|@ts-(?:ignore|nocheck|expect-error)/i.test(line));
    if (hidesIssue) reasons.push(`hiding an issue with a comment is not allowed: ${file.path}`);
    const lower = file.path.toLowerCase();
    const basename = lower.split('/').at(-1) ?? lower;
    if (
      basename === 'package.json' ||
      ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml'].includes(basename) ||
      lower.startsWith('.github/') ||
      basename === '.gitlab-ci.yml' ||
      basename === 'sonar-project.properties' ||
      basename === '.sonarcloud.properties' ||
      basename === '.env' ||
      basename.startsWith('.env.')
    ) {
      reasons.push(`protected file is not allowed: ${file.path}`);
    }
  }
  return reasons;
}

/** Say exactly what is still wrong, so the second try has something to act on. */
function confirmationReasons(result: ConfirmationResult): string[] {
  const reason = result.reason ?? result.status;
  if (result.reason !== 'new-findings') return [reason];
  return result.newFindings.slice(0, 5).map((finding) =>
    `${reason}: line ${finding.line}: ${finding.ruleId ?? 'parse error'}: ${finding.message}`);
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  const detail = (error as { error?: unknown } | null)?.error;
  return typeof detail === 'string' ? detail : JSON.stringify(error);
}

function transientReason(error: unknown): WaitReason | undefined {
  const text = errorText(error);
  if (/429|usage[- ]limit|rate[- ]limit|quota|insufficient credit/i.test(text)) return 'usage-limit';
  if (/\b5\d\d\b|network|outage|timeout|timed out|ECONN|connection/i.test(text)) return 'outage';
  return undefined;
}

export async function runJob(brief: ScoutBrief, options: JobOptions): Promise<JobResult> {
  recordHandoff(options.logger, 'Scout', 'Fixer', brief.brief);
  let rejectionReasons: readonly string[] = [];
  for (const tryNumber of [1, 2] as const) {
    const result = await runJobTry(brief, tryNumber, rejectionReasons, options);
    if (result.status !== 'retry') {
      // A deferred job was never judged, so it must come back to the queue.
      if (result.status !== 'deferred') await options.store.finishJob(brief.key, result);
      recordHandoff(options.logger, 'Verifier', 'Reporter', `${result.status}: ${result.reasons.join('; ')}`);
      return result;
    }
    rejectionReasons = result.reasons;
  }
  throw new Error('Unreachable job attempt state.');
}

function restoreState(state: TryState, checkpoint: AgentWorkflowCheckpoint): void {
  const nodes = checkpoint.state['nodes'] as Record<string, { content?: unknown }>;
  const prepare = nodes['prepare']?.content as { worktree?: string } | undefined;
  const fix = nodes['fix']?.content as { commitSha?: string; diff?: DiffFile[] } | undefined;
  const publish = nodes['publish']?.content as {
    commitSha?: string;
    pullRequest?: PublishResult['pullRequest'];
  } | undefined;
  state.worktree = prepare?.worktree ?? state.worktree;
  state.commitSha = publish?.commitSha ?? fix?.commitSha ?? state.commitSha;
  state.pullRequest = publish?.pullRequest ?? state.pullRequest;
  state.diff = fix?.diff ?? state.diff;
  for (const step of ['gate', 'publish', 'confirm', 'test', 'fix', 'prepare']) {
    const outcome = nodes[step]?.content as StepOutcome | undefined;
    if (outcome?.step === step) {
      state.lastStep = step;
      state.outcome = outcome;
      break;
    }
  }
  const failedStep = (checkpoint.state['steps'] as { nodeId: string; status: string }[])
    .find((step) => step.status === 'failed');
  if (failedStep !== undefined) state.lastStep = failedStep.nodeId;
}

export async function runJobTry(
  brief: ScoutBrief,
  tryNumber: 1 | 2,
  rejectionReasons: readonly string[],
  options: JobOptions,
): Promise<JobResult> {
  checkStopped(options);
  const runId = `${brief.key}:try-${tryNumber}`;
  const state: TryState = {
    worktree: undefined,
    commitSha: undefined,
    pullRequest: undefined,
    lastStep: 'prepare',
    outcome: undefined,
    baseBranch: options.repo.baseBranch ?? 'master',
    diff: undefined,
  };
  const beforeContents = await tools(options).showBase(options.repo, brief.path);
  const input = {
    tryId: runId,
    issue: {
      file: brief.path,
      line: brief.line,
      ruleKey: brief.rule,
      ruleMessage: brief.message,
      codeSnippet: codeSnippet(beforeContents, brief.line),
    },
    rejectionReasons: [...rejectionReasons],
    brief: brief.brief,
  };
  const { workflow, toolRegistry } = jobWorkflow(brief, tryNumber, rejectionReasons, beforeContents, options, state);
  const runtime = new OmegaRuntime({ tools: toolRegistry, providers: options.agents.providers });
  const onEvent = async (event: AgentWorkflowStreamEvent): Promise<void> => {
    if (event.kind === 'workflow.checkpointed') {
      await options.store.saveCheckpoint(runId, event.checkpoint);
    }
  };
  const runner = new AgentWorkflowRunner({
    runtime,
    agents: Object.values(options.agents.specs),
    onEvent,
  });

  const waiting = options.waiting ?? new WaitingPolicy();
  let totalWaitMs = 0;
  const maxTotalWaitMs = options.maxTotalWaitMs ?? 45 * 60_000;

  while (true) {
    const saved = await options.store.loadCheckpoint<AgentWorkflowCheckpoint>(runId);
    if (saved !== undefined && saved.checkpoint.phase === 'finished') {
      const nodes = saved.checkpoint.state['nodes'] as Record<string, { content?: unknown }>;
      return nodes['record']?.content as JobResult;
    }
    if (saved !== undefined) restoreState(state, saved.checkpoint);
    const run = saved === undefined
      ? await runner.run(workflow, { input })
      : await runner.resume(
          workflow,
          { input: saved.checkpoint.state['input'] ?? input },
          { checkpoint: saved.checkpoint },
        );
    checkStopped(options);
    if (run.status === 'succeeded') {
      if (run.output === null || run.output === undefined) {
        throw new Error(`Workflow returned no output: ${JSON.stringify(run)}`);
      }
      return run.output as unknown as JobResult;
    }

    const failedStep = run.steps.find((step) => step.status === 'failed');
    if (failedStep !== undefined) state.lastStep = failedStep.nodeId;

    const reason = transientReason(run.output);
    // A busy model is worth a short wait, but a good fix must not hold up the queue for long.
    const finalFailed = failedStep?.nodeId === 'final';
    const waitLimitMs = finalFailed ? Math.min(maxTotalWaitMs, MAX_FINAL_CHECK_WAIT_MS) : maxTotalWaitMs;
    if (finalFailed && (
      reason === undefined || totalWaitMs + retryDelayMs(reason, waiting.waitCount(runId)) > waitLimitMs
    )) {
      return {
        status: 'final-check-not-done',
        reasons: ['final check not done'],
        rejectedBy: 'final',
        pullRequest: state.pullRequest,
        commitSha: state.commitSha,
      };
    }
    if (reason !== undefined) {
      const delayMs = retryDelayMs(reason, waiting.waitCount(runId));
      if (totalWaitMs + delayMs > waitLimitMs) {
        return {
          status: 'deferred',
          reasons: [`deferred after ${totalWaitMs} ms of waiting`],
          rejectedBy: state.lastStep,
          pullRequest: state.pullRequest,
          commitSha: state.commitSha,
        };
      }
      const decision = await waiting.wait(reason, {
        scope: runId,
        ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
        onWait: (wait) => {
          options.logger.warn('waiting before resuming workflow', {
            runId,
            reason: wait.reason,
            delayMs: wait.delayMs,
          });
        },
      });
      totalWaitMs += decision.delayMs;
      continue;
    }
    const rejectedBy = state.lastStep;
    if (tryNumber === 1 && RETRYABLE_STEPS.has(rejectedBy)) {
      const reasons = [errorText(run.output)];
      recordHandoff(options.logger, rejectedBy, 'Fixer', reasons.join('; '));
      return {
        status: 'retry',
        reasons,
        rejectedBy,
        pullRequest: state.pullRequest,
        commitSha: state.commitSha,
      };
    }
    return {
      status: 'dropped',
      reasons: [errorText(run.output)],
      rejectedBy: state.lastStep,
      pullRequest: state.pullRequest,
      commitSha: state.commitSha,
    };
  }
}

function jobWorkflow(
  brief: ScoutBrief,
  tryNumber: 1 | 2,
  rejectionReasons: readonly string[],
  beforeContents: string,
  options: JobOptions,
  state: TryState,
) {
  const dependencies = tools(options);
  const registry = new ToolRegistry();
  const save = (step: string, outcome: StepOutcome): StepOutcome => {
    state.lastStep = step;
    state.outcome = outcome;
    return outcome;
  };

  const prepare = tool({
    name: 'prepare',
    description: 'Create a clean worktree with an idempotency key.',
    inputSchema: { idempotencyKey: 'string' },
    execute: async () => {
      checkStopped(options);
      const prepared = await dependencies.prepare(options.repo);
      state.worktree = prepared.worktree;
      state.baseBranch = prepared.baseBranch;
      return {
        ...save('prepare', accepted('prepare')),
        worktree: prepared.worktree,
        baseBranch: prepared.baseBranch,
      };
    },
  });
  const fix = tool({
    name: 'fix',
    description: 'Run Tirion and commit with an idempotency key.',
    inputSchema: { idempotencyKey: 'string' },
    execute: async () => {
      checkStopped(options);
      if (state.worktree === undefined) throw new Error('prepare did not provide a worktree.');
      const prompt = `${FIX_STEP_INSTRUCTIONS}\n${JSON.stringify({
        file: brief.path,
        line: brief.line,
        ruleKey: brief.rule,
        ruleMessage: brief.message,
        codeSnippet: codeSnippet(beforeContents, brief.line),
        previousRejectionReasons: [...rejectionReasons],
      }, null, 2)}`;
      const result = await dependencies.fix({
        ...options.tirion,
        model: options.strongModel !== undefined && (tryNumber === 2 || isHardRule(brief.rule))
          ? options.strongModel
          : options.tirion.model,
        worktree: state.worktree,
        prompt,
      });
      options.logger.info('Tirion run finished', {
        issue: brief.key,
        status: result.status,
        exitCode: result.exitCode,
        model: result.model,
        ...(result.tokenCounts === undefined ? {} : { usage: result.tokenCounts }),
        ...(result.costUsd === undefined ? {} : { costUsd: result.costUsd }),
        ...(result.status === 'success' ? {} : { output: result.output.slice(-1_000) }),
      });
      if (result.status === 'usage-limit' || result.status === 'connection-lost' || result.exitCode === 75) {
        throw new Error(`Tirion ${result.status}`);
      }
      if (result.status !== 'success') return save('fix', rejected('fix', [
        `Tirion ${result.status}: ${stripVTControlCharacters(result.output).trim().slice(-600)}`,
      ]));
      const committed = await dependencies.commit(options.repo);
      state.commitSha = committed.commitSha;
      const diff = await dependencies.diff(options.repo, state.worktree);
      state.diff = diff.files;
      const safetyReasons = diffSafetyReasons(diff);
      if (safetyReasons.length > 0) {
        return { ...save('fix', rejected('fix', safetyReasons)), diff: diff.files };
      }
      return {
        ...save('fix', accepted('fix')),
        changedFiles: [...committed.changedFiles],
        commitSha: committed.commitSha,
        diff: diff.files.map(({ after: _after, ...file }) => file as DiffFile),
        unified: diff.files.map((file) => file.unified).join('\n'),
        fileAfterChange: diff.files[0]?.after ?? '',
      };
    },
  });
  const test = tool({
    name: 'test',
    description: 'Run the target tests with an idempotency key.',
    inputSchema: { idempotencyKey: 'string' },
    execute: async () => {
      checkStopped(options);
      if (state.worktree === undefined) throw new Error('prepare did not provide a worktree.');
      const result = await dependencies.test(state.worktree);
      return result.exitCode === 0
        ? save('test', accepted('test'))
        : save('test', rejected('test', [stripVTControlCharacters(result.output).slice(-MAX_REASON_CHARS) || `exit ${result.exitCode}`]));
    },
  });
  const confirm = tool({
    name: 'confirm',
    description: 'Confirm the reported issue is gone with an idempotency key.',
    inputSchema: { idempotencyKey: 'string' },
    execute: async () => {
      checkStopped(options);
      if (state.worktree === undefined) throw new Error('prepare did not provide a worktree.');
      const result = await dependencies.confirm(
        brief.rule,
        `${options.repo.sourceRepo}/${brief.path}`,
        `${state.worktree}/${brief.path}`,
        brief.line,
        beforeContents,
      );
      return result.status === 'confirmed'
        ? save('confirm', accepted('confirm'))
        : save('confirm', rejected('confirm', confirmationReasons(result)));
    },
  });
  const publish = tool({
    name: 'publish',
    description: 'Push and open or reuse a draft PR with an idempotency key.',
    inputSchema: { idempotencyKey: 'string', review: 'string' },
    execute: async ({ review }) => {
      checkStopped(options);
      if (review !== undefined && review !== null && review !== '') {
        const verdict = parseReviewVerdict(review);
        if (verdict.verdict === 'reject') return save('review', rejected('review', verdict.reasons));
      }
      const published = await dependencies.publish(options.repo);
      state.commitSha = published.commitSha;
      state.pullRequest = published.pullRequest;
      return {
        ...save('publish', accepted('publish')),
        pullRequest: published.pullRequest,
        commitSha: published.commitSha,
      } as unknown as JsonObject;
    },
  });
  const gate = tool({
    name: 'gate',
    description: 'Wait for the exact-commit SonarQube gate with an idempotency key.',
    inputSchema: { idempotencyKey: 'string' },
    execute: async () => {
      checkStopped(options);
      if (state.commitSha === undefined || state.pullRequest === undefined) {
        throw new Error('publish did not provide gate evidence.');
      }
      const pullRequest = options.pullRequest ?? String(state.pullRequest.number);
      const result = await dependencies.gate(options.projectKey, state.commitSha, pullRequest);
      return result.status === 'passed'
        ? save('gate', accepted('gate'))
        : save('gate', rejected('gate', [`SonarQube ${result.status}`]));
    },
  });
  const record = tool({
    name: 'record',
    description: 'Record ready, retry, dropped, or incomplete final-check evidence.',
    inputSchema: { idempotencyKey: 'string', review: 'string', final: 'string' },
    execute: async ({ review, final }) => {
      checkStopped(options);
      const raw = final ?? review;
      const finalCheckNotDone = typeof raw === 'object' && raw !== null &&
        (raw as { finalCheckNotDone?: unknown }).finalCheckNotDone === true;
      if (finalCheckNotDone) {
        return {
          status: 'final-check-not-done',
          reasons: ['final check not done'],
          rejectedBy: 'final',
          pullRequest: state.pullRequest,
          commitSha: state.commitSha,
        } as unknown as JsonObject;
      }

      let outcome = state.outcome;
      let rejectedBy = outcome?.step ?? 'prepare';
      if (raw !== undefined && raw !== null && raw !== '') {
        const verdict = parseReviewVerdict(raw);
        rejectedBy = final !== undefined && final !== null && final !== '' ? 'final' : 'review';
        outcome = verdict.verdict === 'no-objection'
          ? accepted(rejectedBy)
          : rejected(rejectedBy, verdict.reasons);
      }
      if (outcome === undefined) throw new Error('No workflow outcome to record.');
      const canMarkReady = rejectedBy === 'final' && outcome.accepted && state.outcome?.step === 'gate' &&
        state.outcome?.accepted === true && state.pullRequest !== undefined;
      if (canMarkReady) {
        await dependencies.ready(options.repo, state.pullRequest!.number);
        return {
          status: 'ready',
          reasons: [],
          rejectedBy: undefined,
          pullRequest: state.pullRequest,
          commitSha: state.commitSha,
        } as unknown as JsonObject;
      }

      const reasons = outcome.accepted ? [] : outcome.reasons;
      const retry = tryNumber === 1 && !outcome.accepted &&
        RETRYABLE_STEPS.has(rejectedBy);
      if (retry) recordHandoff(options.logger, rejectedBy, 'Fixer', reasons.join('; '));
      return {
        status: retry ? 'retry' : 'dropped',
        reasons,
        rejectedBy: outcome.accepted ? undefined : rejectedBy,
        pullRequest: state.pullRequest,
        commitSha: state.commitSha,
      } as unknown as JsonObject;
    },
  });
  for (const definition of [prepare, fix, test, confirm, publish, gate, record]) {
    registry.register(definition);
  }

  const key = (step: string): JsonObject => ({ idempotencyKey: `{{input.tryId}}:${step}` });
  const accept = (source: string, target: string) => workflowEdge(source, target, {
    condition: { path: 'output.content.accepted', equals: true },
  });
  const reject = (source: string) => workflowEdge(source, 'record', {
    condition: { path: 'output.content.accepted', equals: false },
  });
  const workflowDefinition = defineWorkflow({
    id: `night-${brief.key}-try-${tryNumber}`,
    name: `Night shift ${brief.key}, try ${tryNumber}`,
    steps: [
      inputStep(),
      toolStep('prepare', prepare, { arguments: key('prepare') }),
      toolStep('fix', fix, { arguments: key('fix') }),
      toolStep('test', test, { arguments: key('test') }),
      toolStep('confirm', confirm, { arguments: key('confirm') }),
      agentStep('review', options.agents.specs.reviewer, {
        input: REVIEW_INPUT,
      }),
      toolStep('publish', publish, {
        arguments: {
          ...key('publish'),
          review: '{{nodes.review.content}}',
        },
      }),
      toolStep('gate', gate, { arguments: key('gate') }),
      agentStep('final', options.agents.specs.final, {
        input: FINAL_INPUT,
      }),
      toolStep('record', record, {
        arguments: {
          ...key('record'),
          review: '{{nodes.review.content}}',
          final: '{{nodes.final.content}}',
        },
      }),
      outputStep('output', { inputFrom: 'nodes.record.content' }),
    ],
    edges: [
      workflowEdge('input', 'prepare'),
      workflowEdge('prepare', 'fix'),
      accept('fix', 'test'),
      reject('fix'),
      accept('test', 'confirm'),
      reject('test'),
      accept('confirm', 'review'),
      reject('confirm'),
      workflowEdge('review', 'publish'),
      accept('publish', 'gate'),
      reject('publish'),
      accept('gate', 'final'),
      reject('gate'),
      workflowEdge('final', 'record'),
      workflowEdge('record', 'output'),
    ],
  });
  return { workflow: workflowDefinition.workflow, toolRegistry: registry };
}
