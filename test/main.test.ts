import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OmegaRuntime, ProviderRegistry } from '@future-agi/omega-core';
import { scriptedModel } from '@future-agi/omega-core/testing';
import { CrewAgents, CREW_MODEL, FINAL_MODEL, type ScoutBrief } from '../src/agents.js';
import { loadConfig } from '../src/config.js';
import { JobStoppedError, runJobTry, type JobOptions, type JobTools } from '../src/job.js';
import { acquireCrewLock } from '../src/lock.js';
import { RunLogger } from '../src/log.js';
import { createCrewDependencies, main, runCrew } from '../src/main.js';
import type { SonarClient } from '../src/sonar.js';
import { Store, atomicWriteFile } from '../src/store.js';
import type { Sleep } from '../src/waiting.js';

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'night-main-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

const brief: ScoutBrief = {
  key: 'issue-1',
  rule: 'javascript:S3923',
  component: 'project:src/a.ts',
  path: 'src/a.ts',
  line: 3,
  message: 'Duplicate branches',
  brief: 'Make the smallest safe fix.',
};

function toolsFixture(): JobTools {
  const pullRequest = { number: 7, url: 'https://example.test/pr/7', isDraft: false };
  return {
    prepare: vi.fn().mockResolvedValue({ worktree: join(directory, 'work tree'), branch: 'night/issue-1', baseBranch: 'master' }),
    fix: vi.fn().mockResolvedValue({ status: 'success', exitCode: 0, output: '', model: 'model', tokenCounts: undefined, costUsd: undefined, process: undefined }),
    commit: vi.fn().mockResolvedValue({ commitSha: 'sha-one', createdCommit: true, changedFiles: ['src/a.ts'] }),
    diff: vi.fn().mockResolvedValue({ files: [{ path: 'src/a.ts', status: 'M', added: 1, deleted: 1, unified: 'diff' }], changedLines: 2 }),
    showBase: vi.fn().mockResolvedValue('one\ntwo\noriginal\nfour\nfive'),
    test: vi.fn().mockResolvedValue({ exitCode: 0, output: '' }),
    confirm: vi.fn().mockResolvedValue({ status: 'confirmed', reason: undefined, rule: 'javascript:S3923', eslintRule: 'sonarjs/no-all-duplicated-branches', beforeFindings: [], afterFindings: [], newFindings: [] }),
    publish: vi.fn().mockResolvedValue({ commitSha: 'sha-one', createdCommit: false, changedFiles: ['src/a.ts'], pullRequest }),
    gate: vi.fn().mockResolvedValue({ status: 'passed', commit: 'sha-one', analysisId: 'analysis', conditions: [] }),
    ready: vi.fn().mockResolvedValue(undefined),
  };
}

function fixture(options: {
  durationMs?: number;
  refreshMs?: number;
  maxRuns?: number;
  sleep?: Sleep;
  found?: ScoutBrief[];
  tools?: JobTools;
} = {}) {
  let time = Date.UTC(2026, 0, 2);
  const now = () => time;
  const sleep: Sleep = options.sleep ?? (async (delayMs) => { time += delayMs; });
  const config = loadConfig({
    RUNS_DIRECTORY: join(directory, 'runs'),
    STATE_DIRECTORY: join(directory, 'state'),
    WORKTREE_ROOT: join(directory, 'worktrees'),
    TARGET_REPO: directory,
    TARGET_FORK: 'owner/fork',
    SONAR_PROJECT_KEY: 'project',
    RUN_DURATION_MS: String(options.durationMs ?? 1000),
    ISSUE_REFRESH_MS: String(options.refreshMs ?? 200),
    MAX_TIRION_RUNS: String(options.maxRuns ?? 50),
  });
  const store = new Store(config.run.stateDirectory, () => new Date(now()));
  const logger = new RunLogger({
    filePath: join(directory, 'runs', '2026-01-02', 'night.log'),
    now: () => new Date(now()),
  });
  const providers = new ProviderRegistry()
    .register(scriptedModel({ id: `bedrock:${CREW_MODEL}`, turns: ['{"verdict":"no-objection","reasons":[]}'] }))
    .register(scriptedModel({ id: `bedrock:${FINAL_MODEL}`, turns: ['{"verdict":"no-objection","reasons":[]}'] }));
  const runtime = new OmegaRuntime({ providers });
  const agents = new CrewAgents(runtime, providers);
  const sonar = { waitForQualityGate: vi.fn() } as unknown as SonarClient;
  const scout = vi.fn().mockResolvedValue(options.found ?? []);
  const tools = options.tools ?? toolsFixture();
  return {
    dependencies: {
      config, environment: {}, store, logger, agents, sonar, tools, scout, now, sleep,
    } as const,
    scout,
    tools,
  };
}

function savedJobOptions(
  dependencies: ReturnType<typeof fixture>['dependencies'],
  issue: ScoutBrief,
  shouldStop?: () => boolean,
): JobOptions {
  return {
    runtime: dependencies.agents.runtime,
    agents: dependencies.agents,
    store: dependencies.store,
    logger: dependencies.logger,
    repo: {
      sourceRepo: dependencies.config.target.sourceRepo!,
      worktreeRoot: dependencies.config.target.worktreeRoot,
      issueKey: 'issue-1',
      configuredFork: dependencies.config.github.targetFork!,
      baseBranch: 'master',
    },
    tirion: {
      resultFile: join(directory, 'result.json'),
      processRecordFile: join(directory, 'process.json'),
      timeoutSeconds: 30,
      providerProfile: 'profile',
      model: 'model',
    },
    sonar: dependencies.sonar,
    projectKey: 'project',
    tools: dependencies.tools,
    sleep: dependencies.sleep,
    ...(shouldStop === undefined ? {} : { shouldStop }),
  };
}

describe('night crew loop', () => {
  it('logs quiet periods, refreshes every 20-minute interval, and writes a final report at the deadline', async () => {
    const { dependencies, scout } = fixture();
    const result = await runCrew(dependencies);

    expect(result.exitCode).toBe(0);
    expect(result.state.waitingMs).toBe(1000);
    expect(result.state.stopReason).toBe('deadline reached');
    expect(scout).toHaveBeenCalledTimes(5);
    const log = await readFile(join(directory, 'runs', '2026-01-02', 'night.log'), 'utf8');
    const lines = log.trim().split('\n').map((line) => JSON.parse(line));
    expect(lines.every((line) => typeof line.timestamp === 'string')).toBe(true);
    expect(lines.filter((line) => line.message === 'quiet')).toHaveLength(5);
    const report = await readFile(join(directory, 'runs', '2026-01-02', 'report.md'), 'utf8');
    expect(report).toContain('Jobs tried: 0; passed: 0; failed: 0');
    expect(report).toContain('Time spent waiting: 0.0 minutes');
  });

  it('works one job at a time, stops at the Tirion run limit, and includes ready PR proof', async () => {
    const queued = { ...brief, key: 'owner/repo:issue 1' };
    const { dependencies, tools } = fixture({
      found: [queued, queued, { ...brief, key: 'issue-2' }, { ...brief, key: 'issue-3', path: 'src/c.ts' }],
      maxRuns: 1,
      durationMs: 5000,
    });
    const result = await runCrew(dependencies);

    expect(result.exitCode).toBe(0);
    expect(result.state.tirionRuns).toBe(1);
    expect(result.state.stopReason).toBe('Tirion run limit reached');
    expect(result.state.jobs).toHaveLength(1);
    expect(result.state.jobs[0]?.issueKey).toBe(queued.key);
    expect(tools.prepare).toHaveBeenCalledTimes(1);
    expect(tools.fix).toHaveBeenCalledTimes(1);
    expect(tools.ready).toHaveBeenCalledTimes(1);
    const report = await readFile(join(directory, 'runs', '2026-01-02', 'report.md'), 'utf8');
    expect(report).toContain('[Open PR](https://example.test/pr/7)');
    expect(report).toContain('SonarQube quality gate passed for the exact commit');
  });

  it.each(['SIGINT', 'SIGTERM'] as const)('honors %s, persists a clean checkpoint boundary, and releases the lock', async (signal) => {
    const sleep = vi.fn(() => new Promise<void>(() => undefined));
    const { dependencies } = fixture({ sleep, durationMs: 60_000 });
    const running = runCrew(dependencies);
    await vi.waitFor(() => { expect(sleep).toHaveBeenCalled(); });

    process.emit(signal);
    const result = await running;

    expect(result.exitCode).toBe(0);
    expect(result.state.cleanExit).toBe(true);
    expect(result.state.stopReason).toBe(`stopped by ${signal}`);
    const lock = acquireCrewLock(join(directory, 'state', 'crew.lock'));
    lock.release();
    const report = await readFile(join(directory, 'runs', '2026-01-02', 'report.md'), 'utf8');
    expect(report).toContain(`Stopped: stopped by ${signal}`);
  });

  it('writes a crash report and exits non-zero when issue discovery fails', async () => {
    const { dependencies, scout } = fixture();
    scout.mockRejectedValue(new Error('SonarQube offline'));

    const result = await runCrew(dependencies);

    expect(result.exitCode).toBe(1);
    expect(result.state.cleanExit).toBe(true);
    expect(result.state.stopReason).toBe('run ended with an error');
    const report = await readFile(join(directory, 'runs', '2026-01-02', 'report.md'), 'utf8');
    expect(report).toContain('SonarQube offline');
    expect(report).toContain('Stopped: run ended with an error');
  });

  it('resumes an unfinished checkpoint in process without repeating prepare', async () => {
    let stopped = false;
    const tools = toolsFixture();
    vi.mocked(tools.prepare).mockImplementation(async () => {
      stopped = true;
      return { worktree: join(directory, 'work tree'), branch: 'night/issue-1', baseBranch: 'master' };
    });
    const { dependencies } = fixture({ tools, durationMs: 1 });
    const options = savedJobOptions(dependencies, brief, () => stopped);
    await expect(runJobTry(brief, 1, [], options)).rejects.toBeInstanceOf(JobStoppedError);

    stopped = false;
    const result = await runCrew(dependencies);

    expect(result.exitCode).toBe(0);
    expect(result.state.jobs[0]?.result.status).toBe('ready');
    expect(tools.prepare).toHaveBeenCalledTimes(1);
    expect(tools.fix).toHaveBeenCalledTimes(1);
  });

  it('continues from a finished retry checkpoint into the second try', async () => {
    const tools = toolsFixture();
    vi.mocked(tools.test)
      .mockResolvedValueOnce({ exitCode: 1, output: 'try again' })
      .mockResolvedValueOnce({ exitCode: 0, output: '' });
    const { dependencies } = fixture({ tools, durationMs: 1 });
    expect((await runJobTry(brief, 1, [], savedJobOptions(dependencies, brief))).status).toBe('retry');

    const result = await runCrew(dependencies);

    expect(result.state.jobs[0]?.result.status).toBe('ready');
    expect(tools.prepare).toHaveBeenCalledTimes(2);
    expect(tools.fix).toHaveBeenCalledTimes(2);
  });

  it('records a previous unclean exit even when there is no checkpoint to resume', async () => {
    const { dependencies } = fixture({ durationMs: 1 });
    await atomicWriteFile(join(directory, 'state', 'nights', '2026-01-02.json'), `${JSON.stringify({
      version: 1,
      date: '2026-01-02',
      startedAt: new Date(dependencies.now()).toISOString(),
      cleanExit: false,
      tirionRuns: 0,
      waitingMs: 0,
      jobs: [],
      crashes: [],
    })}\n`);

    const result = await runCrew(dependencies);

    expect(result.state.crashes).toHaveLength(1);
    expect(result.state.crashes[0]?.runId).toBeUndefined();
    const report = await readFile(join(directory, 'runs', '2026-01-02', 'report.md'), 'utf8');
    expect(report).toContain('no unfinished checkpoint required resumption');
  });

  it('does not start a second Tirion run after the first try exhausts the budget', async () => {
    const tools = toolsFixture();
    vi.mocked(tools.test).mockResolvedValue({ exitCode: 1, output: 'still failing' });
    const { dependencies } = fixture({ tools, found: [brief], maxRuns: 1, durationMs: 5000 });

    const result = await runCrew(dependencies);

    expect(result.state.tirionRuns).toBe(1);
    expect(result.state.jobs[0]?.result.status).toBe('dropped');
    expect(result.state.jobs[0]?.result.reasons.join('; ')).toContain('Tirion run limit reached');
    expect(tools.prepare).toHaveBeenCalledTimes(2);
    expect(tools.fix).toHaveBeenCalledTimes(1);
  });

  it('adds workflow waiting time to the persisted report', async () => {
    const tools = toolsFixture();
    vi.mocked(tools.test)
      .mockRejectedValueOnce(new Error('503 outage'))
      .mockResolvedValueOnce({ exitCode: 0, output: '' });
    const { dependencies } = fixture({ tools, found: [brief], durationMs: 5000 });

    const result = await runCrew(dependencies);

    expect(result.state.jobs[0]?.result.status).toBe('ready');
    expect(result.state.waitingMs).toBe(60_000);
  });

  it('stops an active workflow after its current checkpoint on a signal', async () => {
    const tools = toolsFixture();
    vi.mocked(tools.prepare).mockImplementation(async () => {
      process.emit('SIGTERM');
      return { worktree: join(directory, 'work tree'), branch: 'night/issue-1', baseBranch: 'master' };
    });
    const { dependencies } = fixture({ tools, found: [brief] });

    const result = await runCrew(dependencies);

    expect(result.exitCode).toBe(0);
    expect(result.state.stopReason).toBe('stopped by SIGTERM');
    expect(tools.prepare).toHaveBeenCalledTimes(1);
    expect(tools.fix).not.toHaveBeenCalled();
    expect(await dependencies.store.loadLatestCheckpoint()).toBeDefined();
  });

  it('uses real interruptible timers when no sleep stand-in is supplied', async () => {
    const { dependencies } = fixture({ durationMs: 5, refreshMs: 1 });
    const { now: _fakeNow, sleep: _fakeSleep, ...withoutFakes } = dependencies;

    const result = await runCrew({ ...withoutFakes, now: Date.now });

    expect(result.exitCode).toBe(0);
    expect(result.state.stopReason).toBe('deadline reached');
  });

  it('records a finished checkpoint on crash recovery without repeating its steps or result', async () => {
    const { dependencies, tools } = fixture({ durationMs: 1 });
    const initial = await runJobTry(brief, 1, [], savedJobOptions(dependencies, brief));
    await dependencies.store.finishJob(brief.key, initial);
    await atomicWriteFile(join(directory, 'state', 'nights', '2026-01-02.json'), `${JSON.stringify({
      version: 1,
      date: '2026-01-02',
      startedAt: new Date(dependencies.now()).toISOString(),
      cleanExit: false,
      tirionRuns: 1,
      waitingMs: 0,
      jobs: [{ issueKey: brief.key, path: brief.path, result: initial }],
      crashes: [],
    })}\n`);

    const result = await runCrew(dependencies);

    expect(result.state.jobs).toHaveLength(1);
    expect(result.state.crashes[0]?.runId).toBe('issue-1:try-1');
    expect(tools.prepare).toHaveBeenCalledTimes(1);
    expect(tools.fix).toHaveBeenCalledTimes(1);
  });

  it('filters issues already finished by the durable store before waiting quietly', async () => {
    const { dependencies, tools } = fixture({ found: [brief], durationMs: 1 });
    await dependencies.store.finishJob(brief.key, {
      status: 'dropped', reasons: ['already handled'], rejectedBy: 'test', commitSha: undefined, pullRequest: undefined,
    });

    const result = await runCrew(dependencies);

    expect(result.state.jobs).toEqual([]);
    expect(tools.prepare).not.toHaveBeenCalled();
  });

  it('runs the real main entrypoint with isolated stand-ins and writes its report', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const driver = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures', 'dependencies-driver.mjs');

    const exitCode = await main({
      CREW_DEPENDENCIES_MODULE: driver,
      RUNS_DIRECTORY: join(directory, 'entry-runs'),
      STATE_DIRECTORY: join(directory, 'entry-state'),
      TARGET_REPO: directory,
      TARGET_FORK: 'owner/fork',
      SONAR_PROJECT_KEY: 'project',
      RUN_DURATION_MS: '1',
    });

    expect(exitCode).toBe(0);
    const report = await readFile(join(
      directory, 'entry-runs', new Date().toISOString().slice(0, 10), 'report.md',
    ), 'utf8');
    expect(report).toContain('Jobs tried: 0; passed: 0; failed: 0');
  });

  it('returns a non-zero main result for invalid configuration', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(main({ MAX_TIRION_RUNS: '0' })).resolves.toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('MAX_TIRION_RUNS'));
  });

  it('refuses to run a second crew while the lock owner is alive', async () => {
    const { dependencies } = fixture();
    const lock = acquireCrewLock(join(directory, 'state', 'crew.lock'));
    try {
      const result = await runCrew(dependencies);
      expect(result.exitCode).toBe(1);
      expect(result.state.jobs).toEqual([]);
    } finally {
      lock.release();
    }
  });
});
