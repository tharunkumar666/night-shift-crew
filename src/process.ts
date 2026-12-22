import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';

export interface CommandSpec {
  readonly executable: string;
  readonly prefixArgs?: readonly string[];
}

export interface CommandResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error: Error | undefined;
  readonly timedOut: boolean;
  readonly timeoutMs: number;
}

export interface StartCommandOptions {
  readonly cwd?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly killTree?: (child: ChildProcess) => void;
  readonly detached?: boolean;
}

export interface StartedCommand {
  readonly child: ChildProcess;
  readonly completion: Promise<CommandResult>;
}

export function commandArguments(spec: CommandSpec, args: readonly string[]): string[] {
  return [...(spec.prefixArgs ?? []), ...args];
}

function terminateTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === 'win32') {
    // The full path means a different taskkill earlier on PATH can never run instead.
    const taskkill = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    const killer = spawn(taskkill, ['/PID', String(pid), '/T', '/F'], {
      shell: false,
      windowsHide: true,
      stdio: 'ignore',
    });
    killer.once('error', () => { child.kill('SIGKILL'); });
    killer.once('close', (code) => {
      if (code !== 0) child.kill('SIGKILL');
    });
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

/** Start a program without a shell. Prefix arguments support fake Node programs in tests. */
export function startCommand(
  spec: CommandSpec,
  args: readonly string[],
  options: StartCommandOptions,
): StartedCommand {
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new Error('Command timeoutMs must be a positive finite number.');
  }
  const child = spawn(spec.executable, commandArguments(spec, args), {
    shell: false,
    windowsHide: true,
    cwd: options.cwd,
    env: options.env,
    detached: options.detached ?? process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const completion = new Promise<CommandResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let spawnError: Error | undefined;
    let settled = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      (options.killTree ?? terminateTree)(child);
    }, options.timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr?.on('data', (chunk: string) => { stderr += chunk; });

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode, signal, stdout, stderr, error: spawnError, timedOut, timeoutMs: options.timeoutMs });
      }
    };
    child.once('error', (error) => {
      spawnError = error;
      finish(null, null);
    });
    child.once('close', (exitCode, signal) => finish(exitCode, signal));
  });

  return { child, completion };
}

export async function runCommand(
  spec: CommandSpec,
  args: readonly string[],
  options: StartCommandOptions,
): Promise<CommandResult> {
  return await startCommand(spec, args, options).completion;
}

export function combinedOutput(result: CommandResult): string {
  return `${result.stdout}${result.stderr}`;
}
