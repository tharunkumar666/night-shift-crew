import { readFile, rm } from 'node:fs/promises';
import { buildChildEnv } from './child-env.js';
import type { Environment } from './config.js';
import { atomicWriteFile } from './store.js';
import {
  combinedOutput,
  runCommand,
  startCommand,
  type CommandSpec,
} from './process.js';

export type TirionStatus =
  | 'success'
  | 'failed'
  | 'timed-out'
  | 'connection-lost'
  | 'usage-limit'
  | 'sign-in-problem';

export interface TirionProcessRecord {
  readonly version: 1;
  readonly pid: number;
  readonly startedAt: string;
  readonly startTimeVerified: boolean;
  readonly worktree: string;
}

export interface TokenCounts {
  readonly input: number;
  readonly output: number;
  readonly total: number;
}

export interface TirionRunOptions {
  readonly worktree: string;
  readonly prompt: string;
  readonly resultFile: string;
  readonly processRecordFile: string;
  readonly timeoutSeconds: number;
  readonly providerProfile: string;
  readonly model: string;
  readonly environment?: Environment;
  readonly program?: CommandSpec;
  readonly inspectProcess?: ProcessInspector;
  readonly stopTree?: ProcessTreeStopper;
  readonly onProcessStart?: (record: TirionProcessRecord) => void | Promise<void>;
}

export interface TirionRunResult {
  readonly status: TirionStatus;
  readonly exitCode: number | null;
  readonly output: string;
  readonly model: string;
  readonly tokenCounts: TokenCounts | undefined;
  readonly costUsd: number | undefined;
  readonly process: TirionProcessRecord | undefined;
}

export type ProcessInspector = (pid: number) => Promise<string | undefined>;
export type ProcessTreeStopper = (pid: number) => Promise<void>;

export interface LeftoverOptions {
  readonly inspectProcess?: ProcessInspector;
  readonly stopTree?: ProcessTreeStopper;
}

export type LeftoverResult = 'stopped' | 'not-found' | 'not-matched';

const DEFAULT_PROGRAM: CommandSpec = { executable: 'tirion' };

export function classifyTirionResult(exitCode: number | null, output: string): TirionStatus {
  if (exitCode === 0) return 'success';
  if (exitCode === 143) return 'timed-out';
  if (exitCode === 75) return 'connection-lost';
  if (/usage limit|rate limit|quota exceeded|insufficient (?:credit|quota)|\b429\b/i.test(output)) {
    return 'usage-limit';
  }
  if (/not (?:logged|signed) in|login required|authentication|unauthorized|expired token|invalid (?:api key|token)|\b40[13]\b/i.test(output)) {
    return 'sign-in-problem';
  }
  return 'failed';
}

async function inspectProcess(pid: number): Promise<string | undefined> {
  const isWindows = process.platform === 'win32';
  const result = await runCommand(
    isWindows
      ? {
          executable: 'powershell.exe',
          prefixArgs: ['-NoProfile', '-NonInteractive', '-Command'],
        }
      : { executable: 'ps' },
    isWindows
      ? [`(Get-Process -Id ${pid}).StartTime.ToUniversalTime().ToString('o')`]
      : ['-p', String(pid), '-o', 'lstart='],
    { env: buildChildEnv('test') },
  );
  if (result.exitCode !== 0) return undefined;
  const value = result.stdout.trim();
  if (value === '') return undefined;
  const timestamp = new Date(value);
  return Number.isNaN(timestamp.getTime()) ? undefined : timestamp.toISOString();
}

async function stopProcessTree(pid: number): Promise<void> {
  if (process.platform === 'win32') {
    const result = await runCommand(
      { executable: 'taskkill' },
      ['/PID', String(pid), '/T', '/F'],
      { env: buildChildEnv('test') },
    );
    if (result.exitCode !== 0 && !/not found|not running/i.test(combinedOutput(result))) {
      throw new Error(`Could not stop Tirion process tree ${pid}.`);
    }
    return;
  }

  try {
    process.kill(-pid, 'SIGTERM');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

function isProcessRecord(value: unknown): value is TirionProcessRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<TirionProcessRecord>;
  return record.version === 1 &&
    typeof record.pid === 'number' && Number.isInteger(record.pid) && record.pid > 0 &&
    typeof record.startedAt === 'string' && !Number.isNaN(Date.parse(record.startedAt)) &&
    typeof record.startTimeVerified === 'boolean' &&
    typeof record.worktree === 'string';
}

export async function stopLeftoverTirion(
  processRecordFile: string,
  options: LeftoverOptions = {},
): Promise<LeftoverResult> {
  let record: TirionProcessRecord;
  try {
    const value: unknown = JSON.parse(await readFile(processRecordFile, 'utf8'));
    if (!isProcessRecord(value)) throw new Error('Invalid Tirion process record.');
    record = value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'not-found';
    throw error;
  }

  if (!record.startTimeVerified) return 'not-matched';
  const inspect = options.inspectProcess ?? inspectProcess;
  const startedAt = await inspect(record.pid);
  if (startedAt === undefined) {
    await rm(processRecordFile, { force: true });
    return 'not-found';
  }
  if (startedAt !== record.startedAt) return 'not-matched';

  await (options.stopTree ?? stopProcessTree)(record.pid);
  await rm(processRecordFile, { force: true });
  return 'stopped';
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function numberField(record: Record<string, unknown> | undefined, names: readonly string[]): number | undefined {
  if (record === undefined) return undefined;
  for (const name of names) {
    const value = record[name];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

async function readResultMetrics(resultFile: string, fallbackModel: string): Promise<{
  model: string;
  tokenCounts: TokenCounts | undefined;
  costUsd: number | undefined;
}> {
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = asRecord(JSON.parse(await readFile(resultFile, 'utf8')));
  } catch {
    return { model: fallbackModel, tokenCounts: undefined, costUsd: undefined };
  }

  const usage = asRecord(parsed?.['usage']) ?? asRecord(parsed?.['tokenUsage']);
  const input = numberField(usage ?? parsed, ['inputTokens', 'input_tokens', 'promptTokens']);
  const output = numberField(usage ?? parsed, ['outputTokens', 'output_tokens', 'completionTokens']);
  const total = numberField(usage ?? parsed, ['totalTokens', 'total_tokens']) ??
    (input !== undefined && output !== undefined ? input + output : undefined);
  const tokenCounts = input !== undefined && output !== undefined && total !== undefined
    ? { input, output, total }
    : undefined;
  const costRecord = asRecord(parsed?.['cost']);
  const costUsd = numberField(parsed, ['costUsd', 'cost_usd', 'cost']) ??
    numberField(usage, ['costUsd', 'cost_usd', 'cost']) ??
    numberField(costRecord, ['totalUsd', 'total_usd', 'usd']);
  const model = typeof parsed?.['model'] === 'string'
    ? parsed['model']
    : typeof parsed?.['baseModel'] === 'string' ? parsed['baseModel'] : fallbackModel;
  return { model, tokenCounts, costUsd };
}

export async function runTirion(options: TirionRunOptions): Promise<TirionRunResult> {
  if (!Number.isInteger(options.timeoutSeconds) || options.timeoutSeconds <= 0) {
    throw new Error('Tirion timeoutSeconds must be a positive integer.');
  }

  const recoveryOptions = {
    ...(options.inspectProcess === undefined ? {} : { inspectProcess: options.inspectProcess }),
    ...(options.stopTree === undefined ? {} : { stopTree: options.stopTree }),
  };
  await stopLeftoverTirion(options.processRecordFile, recoveryOptions);
  await rm(options.resultFile, { force: true });

  const args = [
    '--prompt', options.prompt,
    '--cd', options.worktree,
    '--access', 'workspace',
    '--prompt-permission-mode', 'fail-on-ask',
    '--timeout', String(options.timeoutSeconds),
    '--result-file', options.resultFile,
    '--build-provider-profile', options.providerProfile,
    '--build-base-model', options.model,
  ];
  const started = startCommand(options.program ?? DEFAULT_PROGRAM, args, {
    cwd: options.worktree,
    env: buildChildEnv('tirion', options.environment),
    detached: process.platform !== 'win32',
  });

  let record: TirionProcessRecord | undefined;
  const pid = started.child.pid;
  if (pid !== undefined) {
    const inspectedStart = await (options.inspectProcess ?? inspectProcess)(pid);
    record = {
      version: 1,
      pid,
      startedAt: inspectedStart ?? new Date().toISOString(),
      startTimeVerified: inspectedStart !== undefined,
      worktree: options.worktree,
    };
    try {
      await atomicWriteFile(options.processRecordFile, `${JSON.stringify(record, null, 2)}\n`);
      await options.onProcessStart?.(record);
    } catch (error) {
      await (options.stopTree ?? stopProcessTree)(pid).catch(() => undefined);
      await started.completion;
      throw error;
    }
  }

  const result = await started.completion;
  if (record !== undefined) {
    await rm(options.processRecordFile, { force: true });
  }
  const output = combinedOutput(result) || result.error?.message || '';
  const metrics = await readResultMetrics(options.resultFile, options.model);
  return {
    status: classifyTirionResult(result.exitCode, output),
    exitCode: result.exitCode,
    output,
    ...metrics,
    process: record,
  };
}
