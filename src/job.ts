import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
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
import { CrewAgents, parseReviewVerdict, recordHandoff, type ScoutBrief } from './agents.js';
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
import { WaitingPolicy, type Sleep, type WaitReason } from './waiting.js';

export interface JobTools {
  prepare(options: RepoOptions): Promise<PreparedWorktree>;
  fix(options: TirionRunOptions): Promise<TirionRunResult>;
  commit(options: RepoOptions): Promise<CommitResult>;
  test(worktree: string): Promise<{ exitCode: number | null; output: string }>;
  confirm(rule: string, beforeFile: string, afterFile: string, issueLine: number): Promise<ConfirmationResult>;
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
  readonly sonar: SonarClient;
  readonly projectKey: string;
  readonly pullRequest?: string;
  readonly tools?: Partial<JobTools>;
  readonly waiting?: WaitingPolicy;
  readonly sleep?: Sleep;
}

export type JobStatus = 'ready' | 'dropped' | 'final-check-not-done' | 'retry';

export interface JobResult {
  readonly status: JobStatus;
  readonly reasons: readonly string[];
  readonly rejectedBy: string | undefined;
  readonly pullRequest: PublishResult['pullRequest'] | undefined;
  readonly commitSha: string | undefined;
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
}

function defaultTools(options: JobOptions): JobTools {
  return {
    prepare: prepareWorktree,
    fix: runTirion,
    commit: commitChanges,
    test: async (worktree) => {
      const result = await runCommand(defaultNpmProgram(), ['test'], {
        cwd: worktree,
        env: buildChildEnv('test', options.repo.environment),
        timeoutMs: 120_000,
      });
      return { exitCode: result.exitCode, output: `${result.stdout}${result.stderr}` };
    },
    confirm: async (rule, beforeFile, afterFile, issueLine) => await confirmRuleChange({
      rule,
      beforeFile,
      afterFile,
      issueLine,
      ...(options.repo.environment === undefined ? {} : { environment: options.repo.environment }),
    }),
    publish: publishRepository,
    gate: async (projectKey, commit, pullRequest) => await options.sonar.waitForQualityGate({
      projectKey,
      commit,
      pullRequest,
    }),
    ready: markPullRequestReady,
  };
}

function tools(options: JobOptions): JobTools {
  return { ...defaultTools(options), ...options.tools };
}

function accepted(step: string): StepOutcome {
  return { step, accepted: true, reasons: [] };
}

function rejected(step: string, reasons: readonly string[]): StepOutcome {
  return { step, accepted: false, reasons: [...reasons] };
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return JSON.stringify(error);
}

function transientReason(error: unknown): WaitReason | undefined {
  const text = errorText(error);
  if (/429|usage limit|rate limit|quota|insufficient credit/i.test(text)) return 'usage-limit';
  if (/5\d\d|network|outage|timeout|timed out|ECONN|connection/i.test(text)) return 'outage';
  return undefined;
}

function isFinalUnavailable(state: TryState, output: unknown): boolean {
  return /model|agent|provider|final|error/i.test(errorText(output));
}

export async function runJob(brief: ScoutBrief, options: JobOptions): Promise<JobResult> {
  recordHandoff(options.logger, 'Scout', 'Fixer', brief.brief);
  let rejectionReasons: readonly string[] = [];
  for (const tryNumber of [1, 2] as const) {
    const result = await runJobTry(brief, tryNumber, rejectionReasons, options);
    if (result.status !== 'retry') {
      await options.store.finishJob(brief.key, result);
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
  const fix = nodes['fix']?.content as { commitSha?: string } | undefined;
  const publish = nodes['publish']?.content as {
    commitSha?: string;
    pullRequest?: PublishResult['pullRequest'];
  } | undefined;
  state.worktree = prepare?.worktree ?? state.worktree;
  state.commitSha = publish?.commitSha ?? fix?.commitSha ?? state.commitSha;
  state.pullRequest = publish?.pullRequest ?? state.pullRequest;
  for (const step of ['gate', 'publish', 'confirm', 'test', 'fix', 'prepare']) {
    const outcome = nodes[step]?.content as StepOutcome | undefined;
    if (outcome?.step === step) {
      state.lastStep = step;
      state.outcome = outcome;
      break;
    }
  }
}

export async function runJobTry(
  brief: ScoutBrief,
  tryNumber: 1 | 2,
  rejectionReasons: readonly string[],
  options: JobOptions,
): Promise<JobResult> {
  const runId = `${brief.key}:try-${tryNumber}`;
  const state: TryState = {
    worktree: undefined,
    commitSha: undefined,
    pullRequest: undefined,
    lastStep: 'prepare',
    outcome: undefined,
  };
  const input = {
    tryId: runId,
    brief: brief.brief,
    rejectionReasons: [...rejectionReasons],
  };
  const { workflow, toolRegistry } = jobWorkflow(brief, tryNumber, rejectionReasons, options, state);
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
    if (run.status === 'succeeded') {
      if (run.output === null || run.output === undefined) {
        throw new Error(`Workflow returned no output: ${JSON.stringify(run)}`);
      }
      return run.output as unknown as JobResult;
    }

    if (run.steps.some((step) => step.nodeId === 'final') && isFinalUnavailable(state, run.output)) {
      return {
        status: 'final-check-not-done',
        reasons: ['final check not done'],
        rejectedBy: 'final',
        pullRequest: state.pullRequest,
        commitSha: state.commitSha,
      };
    }
    const reason = transientReason(run.output);
    if (reason !== undefined) {
      await (options.waiting ?? new WaitingPolicy()).wait(reason, {
        scope: runId,
        ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
        onWait: (decision) => {
          options.logger.warn('waiting before resuming workflow', {
            runId,
            reason: decision.reason,
            delayMs: decision.delayMs,
          });
        },
      });
      continue;
    }
    const rejectedBy = state.lastStep;
    if (tryNumber === 1 && ['test', 'confirm', 'review', 'publish', 'gate', 'final'].includes(rejectedBy)) {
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
      reasons: [typeof run.output === 'string' ? run.output : JSON.stringify(run.output)],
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
      const prepared = await dependencies.prepare(options.repo);
      state.worktree = prepared.worktree;
      return { ...save('prepare', accepted('prepare')), worktree: prepared.worktree };
    },
  });
  const fix = tool({
    name: 'fix',
    description: 'Run Tirion and commit with an idempotency key.',
    inputSchema: { idempotencyKey: 'string' },
    execute: async () => {
      if (state.worktree === undefined) throw new Error('prepare did not provide a worktree.');
      const prompt = `${brief.brief}\n${rejectionReasons.join('\n')}`;
      const result = await dependencies.fix({
        ...options.tirion,
        worktree: state.worktree,
        prompt,
      });
      if (result.status !== 'success') return save('fix', rejected('fix', [result.status]));
      const committed = await dependencies.commit(options.repo);
      state.commitSha = committed.commitSha;
      return { ...save('fix', accepted('fix')), changedFiles: [...committed.changedFiles], commitSha: committed.commitSha };
    },
  });
  const test = tool({
    name: 'test',
    description: 'Run the target tests with an idempotency key.',
    inputSchema: { idempotencyKey: 'string' },
    execute: async () => {
      if (state.worktree === undefined) throw new Error('prepare did not provide a worktree.');
      const result = await dependencies.test(state.worktree);
      return result.exitCode === 0
        ? save('test', accepted('test'))
        : save('test', rejected('test', [result.output || `exit ${result.exitCode}`]));
    },
  });
  const confirm = tool({
    name: 'confirm',
    description: 'Confirm the reported issue is gone with an idempotency key.',
    inputSchema: { idempotencyKey: 'string' },
    execute: async () => {
      if (state.worktree === undefined) throw new Error('prepare did not provide a worktree.');
      const result = await dependencies.confirm(
        brief.rule,
        `${options.repo.sourceRepo}/${brief.path}`,
        `${state.worktree}/${brief.path}`,
        brief.line,
      );
      return result.status === 'confirmed'
        ? save('confirm', accepted('confirm'))
        : save('confirm', rejected('confirm', [result.reason ?? result.status]));
    },
  });
  const publish = tool({
    name: 'publish',
    description: 'Push and open or reuse a draft PR with an idempotency key.',
    inputSchema: { idempotencyKey: 'string', review: 'string' },
    execute: async ({ review }) => {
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
        rejectedBy = final !== undefined && final !== '' ? 'final' : 'review';
        outcome = verdict.verdict === 'no-objection'
          ? accepted(rejectedBy)
          : rejected(rejectedBy, verdict.reasons);
      }
      if (outcome === undefined) throw new Error('No workflow outcome to record.');
      const canMarkReady = rejectedBy === 'final' && outcome.accepted && state.lastStep === 'gate' &&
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
        ['test', 'confirm', 'review', 'publish', 'gate', 'final'].includes(rejectedBy);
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
        input: 'Review the changed files and evidence for {{input.tryId}}: {{nodes.fix.content.changedFiles}}. Idempotency key: {{input.tryId}}:review. Return only the required JSON verdict.',
      }),
      toolStep('publish', publish, {
        arguments: {
          ...key('publish'),
          review: '{{nodes.review.content}}',
        },
      }),
      toolStep('gate', gate, { arguments: key('gate') }),
      agentStep('final', options.agents.specs.final, {
        input: 'Final check for {{input.tryId}}. Tests and local confirmation passed and SonarQube passed {{nodes.publish.content.commitSha}}. Idempotency key: {{input.tryId}}:final. Return only the required JSON verdict.',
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
