import { spawn, type ChildProcess } from 'node:child_process';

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
}

export interface StartCommandOptions {
  readonly cwd?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly detached?: boolean;
}

export interface StartedCommand {
  readonly child: ChildProcess;
  readonly completion: Promise<CommandResult>;
}

export function commandArguments(spec: CommandSpec, args: readonly string[]): string[] {
  return [...(spec.prefixArgs ?? []), ...args];
}

/** Start a program without a shell. Prefix arguments support fake Node programs in tests. */
export function startCommand(
  spec: CommandSpec,
  args: readonly string[],
  options: StartCommandOptions,
): StartedCommand {
  const child = spawn(spec.executable, commandArguments(spec, args), {
    shell: false,
    windowsHide: true,
    cwd: options.cwd,
    env: options.env,
    detached: options.detached ?? false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const completion = new Promise<CommandResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let spawnError: Error | undefined;
    let settled = false;
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr?.on('data', (chunk: string) => { stderr += chunk; });

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      if (!settled) {
        settled = true;
        resolve({ exitCode, signal, stdout, stderr, error: spawnError });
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
