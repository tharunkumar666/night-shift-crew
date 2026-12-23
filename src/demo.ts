import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildChildEnv } from './child-env.js';
import type { Environment } from './config.js';
import {
  appendDemoEvent,
  DEMO_BRIEF,
  DEMO_ISSUE_KEY,
  DEMO_RUN_ID,
  demoLine,
  SAMPLE_BEFORE,
  type DemoEvent,
} from './demo-dependencies.js';
import type { JobResult } from './job.js';
import { combinedOutput, runCommand, startCommand, type CommandResult } from './process.js';
import type { NightRunState } from './report.js';
import { Store } from './store.js';

export const DEMO_STEPS = [
  'prepare', 'fix', 'commit', 'test', 'confirm', 'review', 'publish', 'gate', 'final', 'record',
] as const;

const EXPECTED_COUNTS: Readonly<Record<string, number>> = {
  prepare: 1, fix: 2, commit: 1, test: 1, confirm: 1,
  review: 1, publish: 1, gate: 1, final: 1, record: 1,
};
const PROJECT_ROOT = fileURLToPath(new URL('..', import.meta.url));
const DEFAULT_TIMEOUT_MS = 55_000;

export interface DemoChild {
  readonly completion: Promise<CommandResult>;
  kill(signal: NodeJS.Signals): boolean;
}

export interface DemoChildContext {
  readonly directory: string;
  readonly attempt: 1 | 2;
  readonly environment: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
}

export interface DemoRunOptions {
  readonly demoRoot?: string;
  readonly mainPath?: string;
  readonly dependenciesPath?: string;
  readonly now?: () => Date;
  readonly timeoutMs?: number;
  readonly startChild?: (context: DemoChildContext) => DemoChild;
}

export interface DemoCheckResult {
  readonly counts: Record<string, number>;
  readonly failures: string[];
  readonly reportPath: string | undefined;
}

export interface DemoRunResult extends DemoCheckResult {
  readonly passed: boolean;
  readonly directory: string;
}

export function buildDemoEnvironment(
  directory: string,
  dependenciesPath: string,
  attempt: 1 | 2,
  source: Environment = process.env,
  stopAfterReady = false,
): NodeJS.ProcessEnv {
  const home = join(directory, 'home');
  const temporary = join(directory, 'tmp');
  return {
    ...buildChildEnv('test', source),
    CREW_DEPENDENCIES_MODULE: dependenciesPath,
    DEMO_DIRECTORY: directory,
    DEMO_PROCESS_ATTEMPT: String(attempt),
    ...(stopAfterReady ? { DEMO_STOP_AFTER_READY: '1' } : {}),
    RUNS_DIRECTORY: join(directory, 'runs'),
    STATE_DIRECTORY: join(directory, 'state'),
    WORKTREE_ROOT: join(directory, 'worktrees'),
    TARGET_REPO: join(directory, 'sample repo'),
    TARGET_FORK: 'demo/stand-in',
    TARGET_BASE_BRANCH: 'master',
    SONAR_PROJECT_KEY: 'demo-project',
    RUN_DURATION_MS: '50000',
    ISSUE_REFRESH_MS: '25',
    MAX_TIRION_RUNS: '10',
    MAX_TIRION_COST_USD: '1',
    GATE_TIMEOUT_MS: '1000',
    GATE_POLL_INTERVAL_MS: '10',
    TIRION_TIMEOUT_SECONDS: '30',
    HOME: home,
    USERPROFILE: home,
    TEMP: temporary,
    TMP: temporary,
    TMPDIR: temporary,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GH_PROMPT_DISABLED: '1',
  };
}

export async function createDemoDirectory(demoRoot: string, now = new Date()): Promise<string> {
  await mkdir(demoRoot, { recursive: true });
  const timestamp = now.toISOString().replaceAll(':', '-').replaceAll('.', '-');
  const directory = join(demoRoot, timestamp);
  await mkdir(directory);
  await Promise.all(['home', 'tmp'].map((name) => mkdir(join(directory, name))));
  return directory;
}

async function git(cwd: string, args: readonly string[], environment: Environment): Promise<void> {
  const result = await runCommand({ executable: 'git' }, ['-C', cwd, ...args], {
    env: buildChildEnv('test', environment),
    timeoutMs: 10_000,
  });
  if (result.exitCode !== 0 || result.timedOut) {
    throw new Error(`git ${args[0]} failed: ${combinedOutput(result).trim()}`);
  }
}

export async function createSampleRepository(directory: string, environment: Environment): Promise<string> {
  const repository = join(directory, 'sample repo');
  await mkdir(join(repository, 'src'), { recursive: true });
  await mkdir(join(repository, 'test'));
  const manifest = {
    name: 'night-shift-demo-sample',
    version: '1.0.0',
    private: true,
    type: 'module',
    scripts: { test: 'node --test' },
  };
  const lock = {
    name: manifest.name,
    version: manifest.version,
    lockfileVersion: 3,
    requires: true,
    packages: { '': { name: manifest.name, version: manifest.version } },
  };
  const test = `import test from 'node:test';
import assert from 'node:assert/strict';
import { describeValue } from '../src/a.js';

test('describeValue keeps its behavior', () => {
  assert.equal(describeValue(true), 'value');
  assert.equal(describeValue(false), 'value');
});
`;
  const npmrc = [
    'offline=true', 'audit=false', 'fund=false', 'update-notifier=false',
    `cache=${join(directory, 'npm cache').replaceAll('\\', '/')}`, '',
  ].join('\n');
  await Promise.all([
    writeFile(join(repository, 'src', 'a.js'), SAMPLE_BEFORE),
    writeFile(join(repository, 'test', 'a.test.js'), test),
    writeFile(join(repository, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`),
    writeFile(join(repository, 'package-lock.json'), `${JSON.stringify(lock, null, 2)}\n`),
    writeFile(join(repository, '.gitignore'), 'node_modules/\n'),
    writeFile(join(repository, '.npmrc'), npmrc),
  ]);
  await git(directory, ['init', '--initial-branch=master', repository], environment);
  await git(repository, ['config', 'user.name', 'Night Shift Demo'], environment);
  await git(repository, ['config', 'user.email', 'demo@example.invalid'], environment);
  await git(repository, ['add', '-A'], environment);
  await git(repository, ['commit', '-m', 'Sample with one SonarQube issue'], environment);
  return repository;
}

export async function readDemoEvents(directory: string): Promise<DemoEvent[]> {
  let contents: string;
  try {
    contents = await readFile(join(directory, 'events.jsonl'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return contents.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as DemoEvent);
}

export function countDemoSteps(events: readonly DemoEvent[]): Record<string, number> {
  const counts = Object.fromEntries(DEMO_STEPS.map((step) => [step, 0]));
  for (const event of events) {
    if (event.event === 'step' && event.phase === 'started' && typeof event.step === 'string') {
      counts[event.step] = (counts[event.step] ?? 0) + 1;
    }
  }
  return counts;
}

export async function waitForDemoEvent(
  directory: string,
  predicate: (event: DemoEvent) => boolean,
  timeoutMs: number,
): Promise<DemoEvent> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const event = (await readDemoEvents(directory)).find(predicate);
    if (event !== undefined) return event;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`Timed out waiting for a demo event after ${timeoutMs} ms.`);
    await new Promise((resolveWait) => { setTimeout(resolveWait, Math.min(25, remaining)); });
  }
}

export function demoOutputLines(output: string): string[] {
  return output.split(/\r?\n/).filter((line) => line !== '').map(demoLine);
}

export function demoTable(counts: Readonly<Record<string, number>>): string[] {
  return [
    demoLine('step       runs'),
    demoLine('---------  ----'),
    ...DEMO_STEPS.map((step) => demoLine(`${step.padEnd(9)} ${String(counts[step] ?? 0)}`)),
  ];
}

function processExit(events: readonly DemoEvent[], attempt: number): DemoEvent | undefined {
  return events.find((event) => event.event === 'process-exit' && event.attempt === attempt);
}

function checkProcessEvents(events: readonly DemoEvent[], failures: string[]): void {
  const first = processExit(events, 1);
  const killedInFix = events.some((event) =>
    event.event === 'step' && event.attempt === 1 && event.step === 'fix' && event.phase === 'middle');
  if (
    !killedInFix || first?.killRequested !== true || first.duringFix !== true ||
    first.signal !== 'SIGKILL' || first.timedOut !== false
  ) failures.push('the first process was not provably killed with SIGKILL during fix');
  const second = processExit(events, 2);
  if (second?.exitCode !== 0 || second.signal !== null || second.timedOut !== false) {
    failures.push('the restarted process did not stop cleanly');
  }
}

function checkCounts(counts: Readonly<Record<string, number>>, failures: string[]): void {
  for (const [step, expected] of Object.entries(EXPECTED_COUNTS)) {
    if (counts[step] !== expected) {
      failures.push(`${step} ran ${counts[step] ?? 0} times instead of ${expected}`);
    }
  }
}

interface ActiveNight {
  readonly id: string;
}

export async function verifyDemo(directory: string): Promise<DemoCheckResult> {
  const events = await readDemoEvents(directory);
  const counts = countDemoSteps(events);
  const failures: string[] = [];
  checkProcessEvents(events, failures);
  checkCounts(counts, failures);

  const store = new Store(join(directory, 'state'));
  const [finished, checkpoint, activeNightText] = await Promise.all([
    store.loadFinishedJob<JobResult>(DEMO_ISSUE_KEY),
    store.loadCheckpoint<{ phase?: string }>(DEMO_RUN_ID),
    readFile(join(directory, 'state', 'current-night.json'), 'utf8'),
  ]);
  if (finished?.result.status !== 'ready') failures.push('the saved job is not ready');
  if (checkpoint?.checkpoint.phase !== 'finished') failures.push('the resumed checkpoint did not finish');

  const activeNight = JSON.parse(activeNightText) as ActiveNight;
  const runDirectory = join(directory, 'runs', activeNight.id);
  const reportPath = join(runDirectory, 'report.md');
  const [report, nightLog, stateText] = await Promise.all([
    readFile(reportPath, 'utf8'),
    readFile(join(runDirectory, 'night.log'), 'utf8'),
    readFile(join(directory, 'state', 'nights', `${activeNight.id}.json`), 'utf8'),
  ]);
  if (!report.includes(`work resumed from ${DEMO_RUN_ID}`)) {
    failures.push('the report does not say the crew recovered from a crash');
  }
  const state = JSON.parse(stateText) as NightRunState;
  if (!state.cleanExit || !state.crashes.some((crash) => crash.runId === DEMO_RUN_ID)) {
    failures.push('the saved night has no clean exit and crash recovery record');
  }
  if (!nightLog.split(/\r?\n/).filter(Boolean).every((line) => line.startsWith('DEMO '))) {
    failures.push('night.log contains a line without the DEMO prefix');
  }
  return { counts, failures, reportPath };
}

function startMainChild(context: DemoChildContext, mainPath: string): DemoChild {
  const started = startCommand({ executable: process.execPath }, [mainPath], {
    cwd: context.directory,
    env: context.environment,
    timeoutMs: context.timeoutMs,
  });
  return {
    completion: started.completion,
    kill: (signal) => started.child.kill(signal),
  };
}

function printChildOutput(result: CommandResult): void {
  for (const line of demoOutputLines(`${result.stdout}${result.stderr}`)) console.log(line);
  if (result.error !== undefined) console.log(demoLine(`child error: ${result.error.message}`));
}

function exitEvent(attempt: 1 | 2, result: CommandResult, killedDuringFix: boolean): DemoEvent {
  return {
    event: 'process-exit',
    attempt,
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    killRequested: killedDuringFix,
    duringFix: killedDuringFix,
  };
}

function remainingTime(deadline: number): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('The 55-second demo time limit expired.');
  return remaining;
}

async function printStepHistory(directory: string): Promise<void> {
  const events = await readDemoEvents(directory);
  for (const event of events) {
    if (event.event === 'step' && event.phase === 'started') {
      console.log(demoLine(`step ${event.step ?? 'unknown'} ran in process ${event.attempt}`));
    }
  }
}

async function runChildren(
  directory: string,
  dependenciesPath: string,
  mainPath: string,
  suppliedStarter: DemoRunOptions['startChild'],
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const starter = suppliedStarter ?? ((context: DemoChildContext) => startMainChild(context, mainPath));
  const start = (attempt: 1 | 2, limitMs: number): DemoChild => {
    const environment = buildDemoEnvironment(
      directory,
      dependenciesPath,
      attempt,
      process.env,
      attempt === 2,
    );
    appendDemoEvent(directory, { event: 'process-started', attempt });
    return starter({ directory, attempt, environment, timeoutMs: Math.min(limitMs, remainingTime(deadline)) });
  };
  let active: DemoChild | undefined;
  try {
    console.log(demoLine('started the first crew process'));
    active = start(1, 20_000);
    await waitForDemoEvent(
      directory,
      (event) => event.event === 'step' && event.attempt === 1 && event.step === 'fix',
      Math.min(15_000, remainingTime(deadline)),
    );
    console.log(demoLine('fixing the real sample file with the Tirion stand-in'));
    await waitForDemoEvent(
      directory,
      (event) => event.event === 'step' && event.attempt === 1 && event.step === 'fix' && event.phase === 'middle',
      Math.min(15_000, remainingTime(deadline)),
    );
    const first = active;
    const killRequested = first.kill('SIGKILL');
    const firstResult = await first.completion;
    active = undefined;
    appendDemoEvent(directory, exitEvent(1, firstResult, killRequested));
    printChildOutput(firstResult);
    if (!killRequested) throw new Error('The first child did not accept SIGKILL.');
    console.log(demoLine('KILLED the first process during fix'));

    const checkpoint = await new Store(join(directory, 'state')).loadCheckpoint(DEMO_RUN_ID);
    if (checkpoint === undefined) throw new Error('No saved checkpoint was found after the kill.');
    console.log(demoLine('restarted the crew with the same folders'));
    active = start(2, 30_000);
    await waitForDemoEvent(
      directory,
      (event) => event.event === 'step' && event.attempt === 2 && event.step === 'fix',
      Math.min(15_000, remainingTime(deadline)),
    );
    console.log(demoLine(`resumed from checkpoint ${DEMO_RUN_ID}`));
    const second = active;
    const secondResult = await second.completion;
    active = undefined;
    appendDemoEvent(directory, exitEvent(2, secondResult, false));
    printChildOutput(secondResult);
    await printStepHistory(directory);
  } finally {
    if (active !== undefined) {
      active.kill('SIGKILL');
      printChildOutput(await active.completion);
    }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runDemo(options: DemoRunOptions = {}): Promise<DemoRunResult> {
  let directory = '';
  try {
    directory = await createDemoDirectory(
      options.demoRoot ?? join(PROJECT_ROOT, 'demo-runs'),
      options.now?.() ?? new Date(),
    );
    console.log(demoLine('Tirion, SonarQube, GitHub, and both models are stand-ins.'));
    console.log(demoLine('This is not the real overnight run; no accounts, keys, or network are used.'));
    console.log(demoLine(`new run folder: ${directory}`));
    const dependenciesPath = options.dependenciesPath ?? join(PROJECT_ROOT, 'dist', 'demo-dependencies.js');
    const environment = buildDemoEnvironment(directory, dependenciesPath, 1);
    await createSampleRepository(directory, environment);
    console.log(demoLine('sample git repository created with one javascript:S3923 issue'));
    await runChildren(
      directory,
      dependenciesPath,
      options.mainPath ?? join(PROJECT_ROOT, 'dist', 'main.js'),
      options.startChild,
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
    const checked = await verifyDemo(directory);
    for (const line of demoTable(checked.counts)) console.log(line);
    if (checked.failures.length > 0) {
      console.log(demoLine(`FAILED: ${checked.failures.join('; ')}`));
      return { ...checked, passed: false, directory };
    }
    console.log(demoLine(`result: ready; report: ${checked.reportPath}`));
    console.log(demoLine('PASSED'));
    return { ...checked, passed: true, directory };
  } catch (error) {
    const events = directory === '' ? [] : await readDemoEvents(directory).catch(() => []);
    const counts = countDemoSteps(events);
    for (const line of demoTable(counts)) console.log(line);
    const reason = errorText(error);
    console.log(demoLine(`FAILED: ${reason}`));
    return {
      passed: false,
      directory,
      counts,
      failures: [reason],
      reportPath: undefined,
    };
  }
}

const entrypoint = process.argv[1];
if (entrypoint !== undefined && import.meta.url === pathToFileURL(resolve(entrypoint)).href) {
  const result = await runDemo();
  process.exitCode = result.passed ? 0 : 1;
}
