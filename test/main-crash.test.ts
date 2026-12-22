import { spawn, type ChildProcess } from 'node:child_process';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildChildEnv } from '../src/child-env.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const mainPath = resolve(root, 'dist', 'main.js');
const driverPath = resolve(root, 'test', 'fixtures', 'crash-driver.mjs');
const execFileAsync = promisify(execFile);
const children = new Set<ChildProcess>();
let directory: string;

beforeAll(async () => {
  await execFileAsync(process.execPath, [
    resolve(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.build.json',
  ], { cwd: root });
}, 120_000);

afterEach(async () => {
  for (const child of children) child.kill('SIGKILL');
  children.clear();
  if (directory !== undefined) await rm(directory, { recursive: true, force: true });
});

function startMain(durationMs: string, stopAfterReady = false) {
  const child = spawn(process.execPath, [mainPath], {
    cwd: root,
    env: {
      ...buildChildEnv('test'),
      CREW_DEPENDENCIES_MODULE: driverPath,
      CREW_TEST_DIRECTORY: directory,
      CREW_TEST_STOP_AFTER_READY: stopAfterReady ? '1' : '',
      RUNS_DIRECTORY: join(directory, 'runs'),
      STATE_DIRECTORY: join(directory, 'state'),
      WORKTREE_ROOT: join(directory, 'worktrees'),
      TARGET_REPO: directory,
      TARGET_FORK: 'owner/fork',
      SONAR_PROJECT_KEY: 'project',
      RUN_DURATION_MS: durationMs,
      ISSUE_REFRESH_MS: '50',
      MAX_TIRION_RUNS: '10',
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  let output = '';
  child.stdout?.on('data', (chunk: string) => { output += chunk; });
  child.stderr?.on('data', (chunk: string) => { output += chunk; });
  const completion = new Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string }>((resolveExit) => {
    child.once('close', (code, signal) => {
      children.delete(child);
      resolveExit({ code, signal, output });
    });
  });
  return { child, completion, output: () => output };
}

async function exitWithin(
  child: ChildProcess,
  completion: Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string }>,
  timeoutMs = 20_000,
) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      completion,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error('main child did not exit in time.'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

describe('main crash recovery', () => {
  it('kills the real main process during fix, resumes without repeating finished steps, and completes the job', async () => {
    directory = await mkdtemp(join(tmpdir(), 'night-main-crash-'));
    const first = startMain('600000');
    const marker = join(directory, 'fix-started.marker');
    try {
      await vi.waitFor(async () => { await access(marker); }, { timeout: 90_000, interval: 100 });
    } catch (error) {
      first.child.kill('SIGKILL');
      const outcome = await exitWithin(first.child, first.completion, 5000);
      throw new Error(`Main never reached the fix step. Child output:\n${outcome.output}`, { cause: error });
    }

    first.child.kill('SIGKILL');
    const killed = await exitWithin(first.child, first.completion);
    expect(killed.code).not.toBe(0);

    const second = startMain('1', true);
    const finishedJobPath = join(directory, 'state', 'finished-jobs', 'issue-1.json');
    const finished = await exitWithin(second.child, second.completion);
    expect(finished.output).not.toContain('crew run failed');
    expect(finished.code).toBe(0);

    const events = (await readFile(join(directory, 'events.jsonl'), 'utf8'))
      .trim().split('\n').map((line) => JSON.parse(line).step as string);
    const counts = Object.fromEntries([...new Set(events)].map((step) => [
      step, events.filter((candidate) => candidate === step).length,
    ]));
    expect(counts).toEqual({
      prepare: 1,
      fix: 2,
      commit: 1,
      test: 1,
      confirm: 1,
      publish: 1,
      gate: 1,
      record: 1,
    });
    const finishedJob = JSON.parse(await readFile(finishedJobPath, 'utf8'));
    expect(finishedJob.result).toMatchObject({ status: 'ready', commitSha: 'sha-one' });
    const checkpoint = JSON.parse(await readFile(join(directory, 'state', 'checkpoints', 'issue-1%3Atry-1.json'), 'utf8'));
    expect(checkpoint.checkpoint.phase).toBe('finished');
    const activeNight = JSON.parse(await readFile(join(directory, 'state', 'current-night.json'), 'utf8'));
    expect(activeNight.deadline).toBe(new Date(Date.parse(activeNight.startedAt) + 600_000).toISOString());
    const report = await readFile(join(directory, 'runs', activeNight.id, 'report.md'), 'utf8');
    expect(report).toContain('[Open PR](https://example.test/pr/7)');
    expect(report).toContain('work resumed from issue-1:try-1');
    expect(report).toContain('Jobs tried: 1; passed: 1; failed: 0');
    await expect(access(join(directory, 'state', 'crew.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
  }, 180_000);
});
