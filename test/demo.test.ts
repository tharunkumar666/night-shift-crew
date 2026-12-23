import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import {
  appendDemoEvent,
  createCrewDependencies,
  DEMO_BRIEF,
  DEMO_ISSUE_KEY,
  DEMO_RUN_ID,
  DemoLogger,
  SAMPLE_BEFORE,
} from '../src/demo-dependencies.js';
import {
  buildDemoEnvironment,
  createSampleRepository,
  demoOutputLines,
  demoTable,
  readDemoEvents,
  runDemo,
  verifyDemo,
  type DemoChild,
  type DemoChildContext,
} from '../src/demo.js';
import type { CommandResult } from '../src/process.js';
import { atomicWriteFile, Store } from '../src/store.js';

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'night demo test '));
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

function commandResult(exitCode: number | null, signal: NodeJS.Signals | null): CommandResult {
  return {
    exitCode,
    signal,
    stdout: 'child plain\nDEMO child prefixed\n',
    stderr: '',
    error: undefined,
    timedOut: false,
    timeoutMs: 1000,
  };
}

function deferredResult() {
  let resolve!: (result: CommandResult) => void;
  const completion = new Promise<CommandResult>((resolveResult) => { resolve = resolveResult; });
  return { completion, resolve };
}

async function writeReadyEvidence(directoryPath: string): Promise<void> {
  const store = new Store(join(directoryPath, 'state'));
  const result = {
    status: 'ready' as const,
    reasons: [],
    rejectedBy: undefined,
    pullRequest: { number: 7, url: 'https://example.test/pr/7', isDraft: true },
    commitSha: 'demo-sha',
  };
  await store.finishJob(DEMO_ISSUE_KEY, result);
  await store.saveCheckpoint(DEMO_RUN_ID, { phase: 'finished', state: {} });
  const nightId = 'demo-night';
  await atomicWriteFile(join(directoryPath, 'state', 'current-night.json'), `${JSON.stringify({
    version: 1,
    id: nightId,
    startedAt: '2026-01-02T03:04:05.000Z',
    deadline: '2026-01-02T03:05:05.000Z',
  })}\n`);
  await atomicWriteFile(join(directoryPath, 'state', 'nights', `${nightId}.json`), `${JSON.stringify({
    version: 1,
    date: nightId,
    startedAt: '2026-01-02T03:04:05.000Z',
    finishedAt: '2026-01-02T03:04:06.000Z',
    cleanExit: true,
    stopReason: 'stopped by SIGTERM',
    tirionRuns: 2,
    waitingMs: 0,
    jobs: [{ issueKey: DEMO_ISSUE_KEY, path: 'src/a.js', result }],
    crashes: [{ detectedAt: '2026-01-02T03:04:05.500Z', runId: DEMO_RUN_ID }],
  })}\n`);
  await atomicWriteFile(
    join(directoryPath, 'runs', nightId, 'report.md'),
    `# Demo report\n\nwork resumed from ${DEMO_RUN_ID}\n`,
  );
  await atomicWriteFile(
    join(directoryPath, 'runs', nightId, 'night.log'),
    'DEMO {"level":"info","message":"first"}\nDEMO {"level":"info","message":"second"}\n',
  );
}

describe('demo isolation and output', () => {
  it('builds the child from an allowlist and leaves every credential out', () => {
    const secrets = {
      AWS_BEARER_TOKEN_BEDROCK: 'aws-secret',
      NVIDIA_API_KEY: 'nvidia-secret',
      SONAR_TOKEN: 'sonar-secret',
      GITHUB_TOKEN: 'github-secret',
      GH_TOKEN: 'gh-secret',
      OMEGA_API_KEY: 'omega-secret',
      TIRION_SETTINGS_PATH: 'private-settings',
      TIRION_HOME: 'private-home',
      CREW_MODEL: 'private-model',
      PATH: process.env['PATH'],
    };
    const environment = buildDemoEnvironment(directory, join(directory, 'dependency module.js'), 2, secrets, true);

    for (const key of Object.keys(secrets).filter((key) => key !== 'PATH')) {
      expect(environment[key]).toBeUndefined();
    }
    expect(environment['PATH']).toBe(process.env['PATH']);
    expect(environment['DEMO_STOP_AFTER_READY']).toBe('1');
    expect(environment['TARGET_REPO']).toBe(join(directory, 'sample repo'));
    expect(environment['RUNS_DIRECTORY']).toBe(join(directory, 'runs'));
    expect(Object.values(environment)).not.toContain('aws-secret');
  });

  it('prefixes child output, tables, and every DemoLogger file and mirror line', async () => {
    const mirror = vi.fn();
    const firstPath = join(directory, 'first.log');
    const secondPath = join(directory, 'nested', 'night.log');
    const logger = new DemoLogger({
      filePath: firstPath,
      secrets: ['literal-secret'],
      now: () => new Date('2026-01-02T03:04:05.000Z'),
      mirror,
    });
    logger.info('literal-secret', { token: 'another-secret', safe: 1 });
    logger.setFilePath(secondPath);
    logger.warn('next');

    for (const path of [firstPath, secondPath]) {
      const lines = (await readFile(path, 'utf8')).trim().split('\n');
      expect(lines.every((line) => line.startsWith('DEMO '))).toBe(true);
      expect(JSON.parse(lines[0]!.slice(5)).timestamp).toBe('2026-01-02T03:04:05.000Z');
    }
    expect(await readFile(firstPath, 'utf8')).not.toContain('literal-secret');
    expect(mirror.mock.calls.every(([line]) => line.startsWith('DEMO '))).toBe(true);
    expect(demoOutputLines('plain\nDEMO already\r\n')).toEqual(['DEMO plain', 'DEMO already']);
    expect(demoTable({}).every((line) => line.startsWith('DEMO '))).toBe(true);
  });
});

describe('demo stand-ins', () => {
  it('edits the sample and uses real git, tests, and the Sonar rule check', async () => {
    const environment = buildDemoEnvironment(directory, join(directory, 'dependencies.js'), 2);
    const sourceRepo = await createSampleRepository(directory, environment);
    const dependencies = createCrewDependencies({ config: loadConfig(environment), environment });
    const repo = {
      sourceRepo,
      worktreeRoot: join(directory, 'worktrees'),
      issueKey: DEMO_ISSUE_KEY,
      configuredFork: 'demo/stand-in',
      baseBranch: 'master',
      environment,
    };
    const prepared = await dependencies.tools.prepare(repo);
    await writeFile(join(directory, 'fix-middle.marker'), 'resumed\n');
    const fixed = await dependencies.tools.fix({ worktree: prepared.worktree, model: 'demo-model' });
    expect(fixed.status).toBe('success');
    const committed = await dependencies.tools.commit(repo);
    expect(committed.changedFiles).toEqual(['src/a.js']);
    expect((await dependencies.tools.test(prepared.worktree)).exitCode).toBe(0);
    const confirmation = await dependencies.tools.confirm(
      DEMO_BRIEF.rule,
      join(sourceRepo, DEMO_BRIEF.path),
      join(prepared.worktree, DEMO_BRIEF.path),
      DEMO_BRIEF.line,
      SAMPLE_BEFORE,
    );
    expect(confirmation.status).toBe('confirmed');
    const published = await dependencies.tools.publish(repo);
    expect(published.commitSha).toBe(committed.commitSha);
    expect((await dependencies.tools.gate('demo-project', committed.commitSha, '7')).status).toBe('passed');
    await dependencies.tools.ready(repo, 7);
    expect(JSON.parse(await readFile(join(directory, 'github.json'), 'utf8')).isDraft).toBe(false);

    expect(await dependencies.scout(undefined, 'demo-project', () => false)).toEqual([DEMO_BRIEF]);
    expect(await dependencies.scout(undefined, 'demo-project', () => true)).toEqual([]);
    expect((await dependencies.agents.review('review')).verdict).toBe('no-objection');
    expect((await dependencies.agents.finalCheck('final')).verdict).toBe('no-objection');
    dependencies.logger.info('stand-in log');
    const steps = (await readDemoEvents(directory)).filter((event) => event.event === 'step').map((event) => event.step);
    expect(steps).toEqual(expect.arrayContaining([
      'prepare', 'fix', 'commit', 'test', 'confirm', 'publish', 'gate', 'record', 'review', 'final',
    ]));
    const printed = vi.mocked(console.log).mock.calls.map(([line]) => String(line));
    expect(printed.every((line) => line.startsWith('DEMO '))).toBe(true);
  }, 30_000);
});

describe('demo lifecycle and checks', () => {
  it('passes from recorded evidence and rejects a repeated finished step', async () => {
    const firstKill = vi.fn();
    const secondKill = vi.fn();
    const startChild = (context: DemoChildContext): DemoChild => {
      if (context.attempt === 1) {
        appendDemoEvent(context.directory, { event: 'step', attempt: 1, step: 'prepare', phase: 'started' });
        appendDemoEvent(context.directory, { event: 'step', attempt: 1, step: 'fix', phase: 'started' });
        appendDemoEvent(context.directory, { event: 'step', attempt: 1, step: 'fix', phase: 'middle' });
        const pending = deferredResult();
        firstKill.mockImplementation((signal: NodeJS.Signals) => {
          const store = new Store(join(context.directory, 'state'));
          void store.saveCheckpoint(DEMO_RUN_ID, { phase: 'running', state: {} }).then(() => {
            pending.resolve(commandResult(null, signal));
          });
          return true;
        });
        return { completion: pending.completion, kill: firstKill };
      }

      for (const step of ['fix', 'commit', 'test', 'confirm', 'review', 'publish', 'gate', 'final', 'record']) {
        appendDemoEvent(context.directory, { event: 'step', attempt: 2, step, phase: 'started' });
      }
      const completion = writeReadyEvidence(context.directory).then(() => commandResult(0, null));
      return { completion, kill: secondKill };
    };

    const result = await runDemo({
      demoRoot: join(directory, 'demo-runs'),
      now: () => new Date('2026-01-02T03:04:05.000Z'),
      startChild,
    });

    expect(result.passed).toBe(true);
    expect(result.failures).toEqual([]);
    expect(result.counts).toMatchObject({ prepare: 1, fix: 2, record: 1 });
    expect(firstKill).toHaveBeenCalledWith('SIGKILL');
    expect(secondKill).not.toHaveBeenCalled();
    const printed = vi.mocked(console.log).mock.calls.map(([line]) => String(line));
    expect(printed.at(-1)).toBe('DEMO PASSED');
    expect(printed.every((line) => line.startsWith('DEMO '))).toBe(true);

    appendDemoEvent(result.directory, { event: 'step', attempt: 2, step: 'prepare', phase: 'started' });
    const failed = await verifyDemo(result.directory);
    expect(failed.failures).toContain('prepare ran 2 times instead of 1');
  }, 30_000);

  it('reports failed saved-evidence checks instead of assuming success', async () => {
    const broken = join(directory, 'broken evidence');
    await writeReadyEvidence(broken);
    const store = new Store(join(broken, 'state'));
    await store.finishJob(DEMO_ISSUE_KEY, {
      status: 'dropped', reasons: ['bad fix'], rejectedBy: 'fix', pullRequest: undefined, commitSha: undefined,
    });
    await store.saveCheckpoint(DEMO_RUN_ID, { phase: 'running', state: {} });
    await atomicWriteFile(join(broken, 'state', 'nights', 'demo-night.json'), `${JSON.stringify({
      version: 1,
      date: 'demo-night',
      startedAt: '2026-01-02T03:04:05.000Z',
      cleanExit: false,
      tirionRuns: 1,
      waitingMs: 0,
      jobs: [],
      crashes: [],
    })}\n`);
    await atomicWriteFile(join(broken, 'runs', 'demo-night', 'report.md'), 'No recovery line.\n');
    await atomicWriteFile(join(broken, 'runs', 'demo-night', 'night.log'), 'unprefixed\n');

    const checked = await verifyDemo(broken);

    expect(checked.failures).toEqual(expect.arrayContaining([
      'the first process was not provably killed with SIGKILL during fix',
      'the restarted process did not stop cleanly',
      'the saved job is not ready',
      'the resumed checkpoint did not finish',
      'the report does not say the crew recovered from a crash',
      'the saved night has no clean exit and crash recovery record',
      'night.log contains a line without the DEMO prefix',
      'prepare ran 0 times instead of 1',
    ]));
  });

  it('fails a timed-out wait and still kills the active child', async () => {
    const pending = deferredResult();
    const kill = vi.fn((signal: NodeJS.Signals) => {
      pending.resolve(commandResult(null, signal));
      return true;
    });
    const result = await runDemo({
      demoRoot: join(directory, 'demo-runs'),
      timeoutMs: 40,
      startChild: () => ({ completion: pending.completion, kill }),
    });

    expect(result.passed).toBe(false);
    expect(result.failures.join(' ')).toContain('Timed out waiting');
    expect(kill).toHaveBeenCalledWith('SIGKILL');
    const printed = vi.mocked(console.log).mock.calls.map(([line]) => String(line));
    expect(printed.at(-1)).toContain('DEMO FAILED:');
    expect(printed.every((line) => line.startsWith('DEMO '))).toBe(true);
  }, 30_000);
});
