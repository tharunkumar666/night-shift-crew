import { access, readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelProvider } from '@future-agi/omega-core';
import { loadConfig } from '../src/config.js';
import { performPreflight, preflightMain, runPreflight } from '../src/preflight.js';
import type { CommandResult, CommandSpec } from '../src/process.js';
import type { SonarIssue } from '../src/sonar.js';

afterEach(() => { vi.restoreAllMocks(); });

const issues: SonarIssue[] = Array.from({ length: 32 }, (_, index) => ({
  key: `issue-${index}`,
  rule: 'javascript:S3923',
  component: `project:src/file-${index}.ts`,
  line: 1,
  message: 'Duplicate branches',
}));

function result(overrides: Partial<CommandResult> = {}): CommandResult {
  return {
    exitCode: 0,
    signal: null,
    stdout: '',
    stderr: '',
    error: undefined,
    timedOut: false,
    timeoutMs: 30_000,
    ...overrides,
  };
}

function fixture(overrides: {
  issues?: SonarIssue[];
  run?: (spec: CommandSpec, args: readonly string[]) => CommandResult;
  modelError?: Error;
  platform?: NodeJS.Platform;
} = {}) {
  const run = vi.fn(async (spec: CommandSpec, args: readonly string[]) => {
    if (overrides.run !== undefined) return overrides.run(spec, args);
    if (spec.executable === 'powershell.exe') {
      return result({ stdout: args[0]?.includes('PowerStatus') ? 'Online\r\n' : 'clear\r\n' });
    }
    return result();
  });
  const sonar = { searchIssues: vi.fn().mockResolvedValue(overrides.issues ?? issues) };
  const crewModel = {
    id: 'model',
    supports: ['text'],
    generate: overrides.modelError === undefined
      ? vi.fn().mockResolvedValue({ content: 'OK' })
      : vi.fn().mockRejectedValue(overrides.modelError),
  } as unknown as ModelProvider;
  const config = loadConfig({
    SONAR_PROJECT_KEY: 'project',
    SONAR_TOKEN: 'preflight-secret',
    TARGET_REPO: 'target repo',
    TARGET_FORK: 'owner/fork',
  });
  return {
    dependencies: {
      config,
      environment: {},
      run,
      sonar,
      crewModel,
      platform: overrides.platform ?? 'win32',
    } as const,
    run,
    sonar,
    crewModel,
  };
}

describe('preflight', () => {
  it('prints one PASS line for every check and runs the target tests exactly three times', async () => {
    const { dependencies, run, sonar, crewModel } = fixture();
    const print = vi.fn();

    await expect(runPreflight(dependencies, print)).resolves.toBe(0);

    expect(print).toHaveBeenCalledTimes(8);
    for (const [index, name] of [
      'GitHub', 'SonarQube', 'Tirion', 'crew model', 'target tests',
      'usable issue queue', 'AC power', 'Windows restart',
    ].entries()) {
      expect(print.mock.calls[index]?.[0]).toMatch(new RegExp(`^PASS ${name}`));
    }
    expect(run.mock.calls.filter(([, args]) => args.length === 1 && args[0] === 'test')).toHaveLength(3);
    expect(sonar.searchIssues).toHaveBeenCalledTimes(1);
    expect(crewModel.generate).toHaveBeenCalledTimes(1);
  });

  it('fails closed, reports every check, and never prints credential values', async () => {
    const { dependencies, run } = fixture({
      issues: issues.slice(0, 31),
      modelError: new Error('provider rejected preflight-secret'),
      run: (spec, args) => {
        if (spec.executable === 'gh') return result({ exitCode: 1, stderr: 'preflight-secret' });
        if (args[0] === 'test') return result({ exitCode: 1, stderr: 'tests failed' });
        if (spec.executable === 'powershell.exe') {
          return result({ stdout: args[0]?.includes('PowerStatus') ? 'Offline' : 'pending' });
        }
        return result();
      },
    });
    const print = vi.fn();

    await expect(runPreflight(dependencies, print)).resolves.toBe(1);

    const lines = print.mock.calls.map(([line]) => line);
    expect(lines).toHaveLength(8);
    expect(lines.filter((line) => line.startsWith('FAIL '))).toHaveLength(6);
    expect(lines.join('\n')).not.toContain('preflight-secret');
    expect(lines.find((line) => line.includes('crew model'))).toContain('[REDACTED]');
    expect(lines.find((line) => line.includes('usable issue queue'))).toContain('only 31');
    expect(run.mock.calls.filter(([, args]) => args[0] === 'test')).toHaveLength(1);
  });

  it('fails unsupported power and restart checks instead of assuming a safe PC', async () => {
    const { dependencies } = fixture({ platform: 'linux' });
    const results = await performPreflight(dependencies);

    expect(results.find((result) => result.name === 'AC power')).toMatchObject({ passed: false });
    expect(results.find((result) => result.name === 'Windows restart')).toMatchObject({ passed: false });
  });

  it.each([
    ['31', true],
    [' 31 ', true],
    ['32', false],
    ['', false],
  ])('uses MIN_USABLE_ISSUES=%j for the issue check', async (minimum, passed) => {
    const { dependencies } = fixture({ issues: issues.slice(0, 31) });
    const results = await performPreflight({ ...dependencies, environment: { MIN_USABLE_ISSUES: minimum } });

    expect(results.find((result) => result.name.startsWith('usable issue queue'))).toMatchObject({ passed });
  });

  it.each(['0', '-1', 'many', '1.5'])('refuses MIN_USABLE_ISSUES=%j', async (minimum) => {
    const { dependencies } = fixture();

    await expect(performPreflight({ ...dependencies, environment: { MIN_USABLE_ISSUES: minimum } }))
      .rejects.toThrow('MIN_USABLE_ISSUES must be a positive integer');
  });

  it('requires all three target test runs to pass consecutively', async () => {
    let testRun = 0;
    const { dependencies, run } = fixture({
      run: (spec, args) => {
        if (args[0] === 'test') {
          testRun += 1;
          return result({ exitCode: testRun === 2 ? 1 : 0 });
        }
        if (spec.executable === 'powershell.exe') {
          return result({ stdout: args[0]?.includes('PowerStatus') ? 'Online' : 'clear' });
        }
        return result();
      },
    });

    const results = await performPreflight(dependencies);
    expect(results.find((result) => result.name.startsWith('target tests'))).toMatchObject({
      passed: false,
      detail: 'target tests failed on run 2 of 3.',
    });
    expect(run.mock.calls.filter(([, args]) => args[0] === 'test')).toHaveLength(2);
  });

  it('runs a tiny headless Tirion prompt in a cleaned temporary folder with the configured model', async () => {
    const { dependencies, run } = fixture();

    await performPreflight(dependencies);

    const call = run.mock.calls.find(([spec]) => spec.executable === 'tirion');
    expect(call).toBeDefined();
    const [, args, options] = call as unknown as [
      CommandSpec,
      readonly string[],
      { cwd: string; timeoutMs: number; env: NodeJS.ProcessEnv },
    ];
    expect(args).not.toContain('--version');
    expect(args[args.indexOf('--prompt') + 1]).toBe('Reply with OK only. Do not edit files.');
    expect(args[args.indexOf('--cd') + 1]).toBe(options.cwd);
    expect(args[args.indexOf('--timeout') + 1]).toBe('120');
    expect(args[args.indexOf('--build-provider-profile') + 1]).toBe('bedrock');
    expect(args[args.indexOf('--build-base-model') + 1]).toBe('qwen.qwen3-coder-next');
    expect(options.timeoutMs).toBe(120_000);
    expect(options.cwd).toContain('night preflight');
    expect(isAbsolute(options.env['TIRION_SETTINGS_PATH'] ?? '')).toBe(true);
    expect(options.env['TIRION_SETTINGS_PATH']).toBe(resolve('../tirion-config/settings.toml'));
    expect(options.env['SONAR_TOKEN']).toBeUndefined();
    await expect(access(options.cwd)).rejects.toMatchObject({ code: 'ENOENT' });
    const githubOptions = (run.mock.calls.find(([spec]) => spec.executable === 'gh') as unknown as [
      CommandSpec, readonly string[], { env: NodeJS.ProcessEnv },
    ])[2];
    expect(githubOptions.env['TIRION_SETTINGS_PATH']).toBeUndefined();
  });

  it('fails the Tirion check when the headless prompt exits non-zero', async () => {
    const { dependencies } = fixture({
      run: (spec, args) => {
        if (spec.executable === 'tirion') return result({ exitCode: 1 });
        if (spec.executable === 'powershell.exe') {
          return result({ stdout: args[0]?.includes('PowerStatus') ? 'Online' : 'clear' });
        }
        return result();
      },
    });

    const results = await performPreflight(dependencies);
    expect(results.find((result) => result.name === 'Tirion')).toMatchObject({ passed: false });
  });

  it('loads the startup env file silently before validating preflight configuration', async () => {
    const loadEnv = vi.spyOn(process, 'loadEnvFile').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(preflightMain({ MAX_TIRION_RUNS: '0' })).resolves.toBe(1);
    expect(loadEnv).toHaveBeenCalledTimes(1);
  });

  it('builds before both npm entrypoints', async () => {
    const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    expect(packageJson.scripts.prestart).toBe('npm run build');
    expect(packageJson.scripts.prepreflight).toBe('npm run build');
  });
});
