import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  OmegaRuntime,
  type AgentWorkflowCheckpoint,
} from '@future-agi/omega-core';
import {
  CrewAgents,
  createProviderRegistry,
  recordHandoff,
  type ScoutBrief,
} from './agents.js';
import {
  configuredSecrets,
  loadConfig,
  type CrewConfig,
  type Environment,
} from './config.js';
import {
  runJob,
  runJobTry,
  JobStoppedError,
  type JobOptions,
  type JobResult,
  type JobTools,
} from './job.js';
import { acquireCrewLock, CrewLockError, type CrewLock } from './lock.js';
import { RunLogger, redactText } from './log.js';
import { resolveActiveNight } from './night.js';
import { renderReport, type NightRunState } from './report.js';
import { SonarClient } from './sonar.js';
import { Store, atomicWriteFile } from './store.js';
import { runTirion, withTirionSettingsPath } from './tirion.js';
import { WaitingPolicy, type Sleep } from './waiting.js';

export interface CrewDependencies {
  readonly config: CrewConfig;
  readonly environment: Environment;
  readonly store: Store;
  readonly logger: RunLogger;
  readonly agents: CrewAgents;
  readonly sonar: SonarClient;
  readonly tools?: Partial<JobTools>;
  readonly scout?: (
    sonar: SonarClient,
    projectKey: string,
    isKnown: (issueKey: string) => Promise<boolean>,
  ) => Promise<ScoutBrief[]>;
  readonly now?: () => number;
  readonly sleep?: Sleep;
}

export interface CrewDependencyContext extends CrewDependencies {
  readonly runDirectory: string;
}

export interface CrewRunResult {
  readonly state: NightRunState;
  readonly exitCode: number;
}

interface CheckpointInput {
  readonly issue?: {
    readonly file?: unknown;
    readonly line?: unknown;
    readonly ruleKey?: unknown;
    readonly ruleMessage?: unknown;
  };
  readonly rejectionReasons?: unknown;
  readonly brief?: unknown;
}

class ShutdownRequested extends Error {}
const REFRESH_FAILURE_LIMIT_MS = 60 * 60_000;

function droppedJob(reason: string, rejectedBy: string): JobResult {
  return {
    status: 'dropped',
    reasons: [reason],
    rejectedBy,
    pullRequest: undefined,
    commitSha: undefined,
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requiredConfig(config: CrewConfig): { projectKey: string; fork: string; sourceRepo: string } {
  const projectKey = config.sonar.projectKey;
  const fork = config.github.targetFork;
  const sourceRepo = config.target.sourceRepo;
  if (projectKey === undefined) throw new Error('SONAR_PROJECT_KEY is required.');
  if (fork === undefined) throw new Error('TARGET_FORK is required.');
  if (sourceRepo === undefined) throw new Error('TARGET_REPO is required.');
  return { projectKey, fork, sourceRepo };
}

function statePath(config: CrewConfig, date: string): string {
  return join(config.run.stateDirectory, 'nights', `${date}.json`);
}

async function loadState(config: CrewConfig, date: string): Promise<NightRunState | undefined> {
  let contents: string;
  try {
    contents = await readFile(statePath(config, date), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const value = JSON.parse(contents) as NightRunState;
  if (
    value.version !== 1 || value.date !== date || typeof value.startedAt !== 'string' ||
    !Number.isSafeInteger(value.tirionRuns) || value.tirionRuns < 0 ||
    typeof value.waitingMs !== 'number' || !Array.isArray(value.jobs) || !Array.isArray(value.crashes)
  ) throw new Error('Night run state is invalid.');
  return value;
}

function issueKey(key: string): string {
  if (/^[A-Za-z0-9._-]+$/.test(key) && key !== '.' && key !== '..') return key;
  const slug = key.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 80) || 'issue';
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 10);
  return `${slug}-${digest}`;
}

function checkpointInput(checkpoint: AgentWorkflowCheckpoint): CheckpointInput {
  const input = checkpoint.state['input'];
  return typeof input === 'object' && input !== null ? input as CheckpointInput : {};
}

function briefFromCheckpoint(
  record: { runId: string; checkpoint: AgentWorkflowCheckpoint },
  projectKey: string,
): { brief: ScoutBrief; tryNumber: 1 | 2; rejectionReasons: readonly string[] } {
  const match = /^(.*):try-(1|2)$/.exec(record.runId);
  const input = checkpointInput(record.checkpoint);
  const issue = input.issue;
  if (match === null || issue === undefined) throw new Error(`Cannot restore job from checkpoint ${record.runId}.`);
  if (
    typeof issue.file !== 'string' || typeof issue.line !== 'number' ||
    typeof issue.ruleKey !== 'string' || typeof issue.ruleMessage !== 'string'
  ) throw new Error(`Checkpoint ${record.runId} has invalid issue data.`);
  const rejectionReasons = Array.isArray(input.rejectionReasons)
    ? input.rejectionReasons.filter((reason): reason is string => typeof reason === 'string')
    : [];
  return {
    brief: {
      key: match[1]!,
      path: issue.file,
      component: `${projectKey}:${issue.file}`,
      line: issue.line,
      rule: issue.ruleKey,
      message: issue.ruleMessage,
      brief: typeof input.brief === 'string' ? input.brief : `Resume the saved fix for ${issue.ruleKey}.`,
    },
    tryNumber: match[2] === '2' ? 2 : 1,
    rejectionReasons,
  };
}

export async function createCrewDependencies(environment: Environment = process.env): Promise<CrewDependencies> {
  const config = loadConfig(environment);
  const runDirectory = config.runsDirectory;
  const logger = new RunLogger({
    filePath: join(config.run.stateDirectory, 'startup.log'),
    secrets: configuredSecrets(config),
    mirror: (line) => { console.log(line); },
  });
  const store = new Store(config.run.stateDirectory);
  const providers = createProviderRegistry(environment, logger);
  const runtime = new OmegaRuntime({ providers });
  const agents = new CrewAgents(runtime, providers, config.models);
  const sonar = new SonarClient({
    hostUrl: config.sonar.hostUrl,
    ...(config.sonar.token === undefined ? {} : { token: config.sonar.token }),
  });
  const base: CrewDependencyContext = { config, environment, store, logger, agents, sonar, runDirectory };
  const modulePath = environment['CREW_DEPENDENCIES_MODULE'];
  if (modulePath === undefined || modulePath.trim() === '') return base;
  const loaded: unknown = await import(pathToFileURL(resolve(modulePath)).href);
  const factory = (loaded as { createCrewDependencies?: unknown }).createCrewDependencies;
  if (typeof factory !== 'function') throw new Error('CREW_DEPENDENCIES_MODULE must export createCrewDependencies.');
  const overrides = await (factory as (context: CrewDependencyContext) => Promise<Partial<CrewDependencies>> | Partial<CrewDependencies>)(base);
  return { ...base, ...overrides };
}

function pullRequestText(brief: ScoutBrief, config: CrewConfig, projectKey: string): { title: string; body: string } {
  const issueUrl = `${config.sonar.hostUrl}/project/issues?${new URLSearchParams({ id: projectKey, open: brief.key }).toString()}`;
  return {
    title: `Fix ${brief.rule} in ${brief.path}`,
    body: [
      `SonarQube issue: [${brief.rule}](${issueUrl}) at \`${brief.path}:${brief.line}\``,
      '',
      `> ${brief.message.replaceAll('\n', ' ')}`,
      '',
      'Changed by Tirion, run by Night Shift Crew. Before this PR was opened, the project\'s tests passed, Sonar\'s rule',
      'no longer flagged the line, and an AI reviewer found no problem.',
      '',
      'It stays a draft until the SonarQube quality gate and the final check also pass. A person decides whether to merge it.',
    ].join('\n'),
  };
}

export async function runCrew(dependencies: CrewDependencies): Promise<CrewRunResult> {
  const { config, store, logger } = dependencies;
  const now = dependencies.now ?? Date.now;
  const secrets = configuredSecrets(config);
  let nightId = 'pending';
  let runDirectory = config.runsDirectory;
  let previousState: NightRunState | undefined;
  let state: NightRunState = {
    version: 1,
    date: nightId,
    startedAt: new Date(now()).toISOString(),
    cleanExit: false,
    tirionRuns: 0,
    waitingMs: 0,
    jobs: [],
    crashes: [],
  };
  let lock: CrewLock | undefined;
  let exitCode = 0;
  let stopRequested = false;
  let stopReason = 'deadline reached';
  const waiters = new Set<() => void>();

  const persist = async (): Promise<void> => {
    await atomicWriteFile(statePath(config, nightId), `${JSON.stringify(state, null, 2)}\n`);
    await atomicWriteFile(
      join(runDirectory, 'report.md'),
      renderReport(state, new Date(now()), secrets),
    );
  };
  const pause: Sleep = async (delayMs) => {
    if (stopRequested || delayMs <= 0) return;
    await new Promise<void>((resolvePause, rejectPause) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        waiters.delete(finish);
        resolvePause();
      };
      waiters.add(finish);
      if (dependencies.sleep === undefined) timer = setTimeout(finish, delayMs);
      else {
        Promise.resolve(dependencies.sleep(delayMs)).then(finish, (error: unknown) => {
          if (!settled) {
            settled = true;
            waiters.delete(finish);
            rejectPause(error);
          }
        });
      }
    });
  };
  const jobSleep: Sleep = async (delayMs) => {
    await pause(delayMs);
    if (stopRequested) throw new ShutdownRequested();
  };
  const isShutdown = (error: unknown): boolean =>
    stopRequested || error instanceof ShutdownRequested || error instanceof JobStoppedError;
  const onSignal = (signal: NodeJS.Signals): void => {
    if (stopRequested) return;
    stopRequested = true;
    stopReason = `stopped by ${signal}`;
    logger.info('shutdown requested; finishing the active checkpoint', { signal });
    for (const wake of waiters) wake();
  };
  const sigint = (): void => { onSignal('SIGINT'); };
  const sigterm = (): void => { onSignal('SIGTERM'); };

  // One line per issue: a deferred job that runs again later replaces its earlier result.
  const recordResult = async (brief: ScoutBrief, result: JobResult): Promise<void> => {
    const entry = { issueKey: brief.key, path: brief.path, rule: brief.rule, result };
    const position = state.jobs.findIndex((job) => job.issueKey === brief.key);
    state = {
      ...state,
      jobs: position === -1 ? [...state.jobs, entry] : state.jobs.with(position, entry),
    };
    await persist();
  };

  let signInFailures = 0;
  /** Why no more Tirion runs may start tonight, if there is a reason. */
  const tirionStopReason = (): string | undefined => {
    if (state.tirionRuns >= config.limits.maxTirionRuns) return 'Tirion run limit reached';
    if ((state.costUsd ?? 0) >= config.limits.maxTirionCostUsd) return 'Tirion cost limit reached';
    // Two in a row, so one misread error message cannot end the night.
    if (signInFailures >= 2) return 'Tirion could not sign in; check its key';
    return undefined;
  };

  const jobOptions = (brief: ScoutBrief, waiting: WaitingPolicy): JobOptions => {
    const required = requiredConfig(config);
    const configuredFix = dependencies.tools?.fix ?? runTirion;
    const tools: Partial<JobTools> = {
      ...dependencies.tools,
      fix: async (input) => {
        if (stopRequested) throw new ShutdownRequested();
        const blocked = tirionStopReason();
        if (blocked !== undefined) throw new Error(`${blocked}; no new run was started.`);
        state = { ...state, tirionRuns: state.tirionRuns + 1 };
        logger.info('Tirion run started', { issue: brief.key, runNumber: state.tirionRuns });
        await persist();
        const result = await configuredFix(input);
        signInFailures = result.status === 'sign-in-problem' ? signInFailures + 1 : 0;
        state = { ...state, costUsd: (state.costUsd ?? 0) + (result.costUsd ?? 0) };
        await persist();
        return result;
      },
    };
    return {
      runtime: dependencies.agents.runtime,
      agents: dependencies.agents,
      store,
      logger,
      repo: {
        sourceRepo: required.sourceRepo,
        worktreeRoot: config.target.worktreeRoot,
        issueKey: issueKey(brief.key),
        configuredFork: required.fork,
        baseBranch: config.target.baseBranch,
        environment: dependencies.environment,
        pullRequestText: pullRequestText(brief, config, required.projectKey),
      },
      strongModel: config.models.tirionStrong,
      tirion: {
        resultFile: join(config.run.stateDirectory, 'tirion-result.json'),
        processRecordFile: join(config.run.stateDirectory, 'tirion-process.json'),
        timeoutSeconds: config.run.tirionTimeoutSeconds,
        providerProfile: config.run.providerProfile,
        model: config.models.tirion,
        environment: withTirionSettingsPath(dependencies.environment),
      },
      sonar: dependencies.sonar,
      projectKey: required.projectKey,
      gate: { timeoutMs: config.limits.gateTimeoutMs, pollIntervalMs: config.limits.gatePollIntervalMs },
      tools,
      waiting,
      sleep: jobSleep,
      shouldStop: () => stopRequested,
    };
  };

  try {
    lock = acquireCrewLock(join(config.run.stateDirectory, 'crew.lock'));
    const night = await resolveActiveNight(config, now());
    nightId = night.id;
    runDirectory = join(config.runsDirectory, night.id);
    logger.setFilePath(join(runDirectory, 'night.log'));
    previousState = await loadState(config, night.id);
    state = previousState ?? {
      version: 1,
      date: night.id,
      startedAt: night.startedAt,
      cleanExit: false,
      tirionRuns: 0,
      waitingMs: 0,
      jobs: [],
      crashes: [],
    };
    process.once('SIGINT', sigint);
    process.once('SIGTERM', sigterm);
    const latest = await store.loadLatestCheckpoint<AgentWorkflowCheckpoint>();
    const { finishedAt: _finishedAt, stopReason: _oldStopReason, ...openState } = state;
    state = { ...openState, cleanExit: false };
    if (previousState !== undefined && !previousState.cleanExit) {
      state = {
        ...state,
        crashes: [...state.crashes, {
          detectedAt: new Date(now()).toISOString(),
          ...(latest === undefined ? {} : { runId: latest.runId }),
        }],
      };
      logger.warn('previous crew did not exit cleanly; recovering', { checkpoint: latest?.runId });
    }
    stopReason = 'deadline reached';
    await persist();
    const required = requiredConfig(config);

    const waiting = new WaitingPolicy();
    let accountedJobWaitMs = 0;
    const accountJobWaits = async (): Promise<void> => {
      const delta = waiting.totalWaitMs - accountedJobWaitMs;
      if (delta > 0) {
        state = { ...state, waitingMs: state.waitingMs + delta };
        accountedJobWaitMs = waiting.totalWaitMs;
        await persist();
      }
    };

    if (latest !== undefined) {
      const restored = briefFromCheckpoint(latest, required.projectKey);
      const finished = await store.loadFinishedJob<JobResult>(restored.brief.key);
      if (finished !== undefined) {
        if (previousState !== undefined) await recordResult(restored.brief, finished.result);
      } else {
        logger.info('resuming unfinished job before taking new work', { runId: latest.runId });
        recordHandoff(logger, 'Store', 'Fixer', `resume ${latest.runId}`);
        let result: JobResult;
        try {
          result = await runJobTry(
            restored.brief,
            restored.tryNumber,
            restored.rejectionReasons,
            jobOptions(restored.brief, waiting),
          );
          if (result.status === 'retry' && restored.tryNumber === 1) {
            result = await runJobTry(restored.brief, 2, result.reasons, jobOptions(restored.brief, waiting));
          }
        } catch (error) {
          if (isShutdown(error)) throw error;
          const message = redactText(errorText(error), secrets);
          logger.error('resumed job failed; recording it as dropped and continuing', {
            issue: restored.brief.key,
            error: message,
          });
          result = droppedJob(message, 'resume');
        }
        if (result.status !== 'deferred') await store.finishJob(restored.brief.key, result);
        recordHandoff(logger, 'Verifier', 'Reporter', `${result.status}: ${result.reasons.join('; ')}`);
        await accountJobWaits();
        await recordResult(restored.brief, result);
      }
    }

    const deadline = Date.parse(night.deadline);
    let nextRefreshAt = now();
    let refreshFailuresStartedAt: number | undefined;
    let queue: ScoutBrief[] = [];

    while (!stopRequested && now() < deadline && tirionStopReason() === undefined) {
      if (now() >= nextRefreshAt) {
        const scout = dependencies.scout ?? dependencies.agents.scout.bind(dependencies.agents);
        try {
          const known = new Set(queue.map((issue) => issue.key));
          const isKnown = async (key: string): Promise<boolean> => known.has(key) || await store.isJobFinished(key);
          const found = await scout(dependencies.sonar, required.projectKey, isKnown);
          for (const issue of found) {
            if (await isKnown(issue.key)) continue;
            queue.push(issue);
            known.add(issue.key);
          }
          refreshFailuresStartedAt = undefined;
          logger.info('issue queue refreshed', { queued: queue.length, received: found.length });
        } catch (error) {
          if (isShutdown(error)) throw error;
          const failedAt = now();
          refreshFailuresStartedAt ??= failedAt;
          const continuousFailureMs = failedAt - refreshFailuresStartedAt;
          logger.warn('issue refresh failed; keeping the current queue', {
            error: redactText(errorText(error), secrets),
            continuousFailureMs,
          });
          if (continuousFailureMs >= REFRESH_FAILURE_LIMIT_MS) {
            stopReason = 'issue refresh failed continuously for 60 minutes';
            break;
          }
        }
        nextRefreshAt = now() + config.run.issueRefreshMs;
      }

      if (queue.length === 0) {
        const wakeAt = Math.min(nextRefreshAt, deadline);
        const delayMs = wakeAt - now();
        if (delayMs <= 0) continue;
        logger.info('quiet', { waitingMs: delayMs, reason: 'no queued issues' });
        const waitStarted = now();
        await pause(delayMs);
        state = { ...state, waitingMs: state.waitingMs + Math.max(0, now() - waitStarted) };
        await persist();
        continue;
      }

      const brief = queue.shift()!;
      logger.info('job started', { issue: brief.key, file: brief.path });
      let result: JobResult;
      try {
        result = await runJob(brief, jobOptions(brief, waiting));
      } catch (error) {
        if (isShutdown(error)) throw error;
        const message = redactText(errorText(error), secrets);
        logger.error('job failed; recording it as dropped and continuing with the next job', {
          issue: brief.key,
          error: message,
        });
        result = droppedJob(message, 'job');
        await store.finishJob(brief.key, result);
      }
      await accountJobWaits();
      await recordResult(brief, result);
      logger.info('job finished', { issue: brief.key, status: result.status, reasons: result.reasons });
    }
    if (stopRequested) stopReason = stopReason.startsWith('stopped by') ? stopReason : 'shutdown requested';
    else stopReason = tirionStopReason() ?? stopReason;
  } catch (error) {
    if (isShutdown(error)) {
      if (!stopReason.startsWith('stopped by')) stopReason = 'shutdown requested';
    } else if (error instanceof CrewLockError && lock === undefined) {
      logger.error('crew could not start', { error: error.message });
      return { state, exitCode: 1 };
    } else {
      exitCode = 1;
      stopReason = 'run ended with an error';
      const message = redactText(errorText(error), secrets);
      state = {
        ...state,
        crashes: [...state.crashes, { detectedAt: new Date(now()).toISOString(), error: message }],
      };
      logger.error('crew run failed', { error: message });
    }
  } finally {
    process.removeListener('SIGINT', sigint);
    process.removeListener('SIGTERM', sigterm);
    if (lock !== undefined) {
      state = {
        ...state,
        cleanExit: true,
        finishedAt: new Date(now()).toISOString(),
        stopReason,
      };
      try {
        await persist();
      } catch (error) {
        exitCode = 1;
        console.error(redactText(`Could not finish the run report: ${errorText(error)}`, secrets));
      } finally {
        lock.release();
      }
    }
  }
  return { state, exitCode };
}

export async function main(environment: Environment = process.env): Promise<number> {
  try {
    try {
      process.loadEnvFile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const dependencies = await createCrewDependencies(environment);
    return (await runCrew(dependencies)).exitCode;
  } catch (error) {
    console.error(redactText(errorText(error)));
    return 1;
  }
}

const entrypoint = process.argv[1];
if (entrypoint !== undefined && import.meta.url === pathToFileURL(resolve(entrypoint)).href) {
  process.exitCode = await main();
}
