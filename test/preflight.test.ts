import { describe, expect, it, vi } from 'vitest';
import type { ModelProvider } from '@future-agi/omega-core';
import { loadConfig } from '../src/config.js';
import { performPreflight, runPreflight } from '../src/preflight.js';
import type { CommandResult, CommandSpec } from '../src/process.js';
import type { SonarIssue } from '../src/sonar.js';

const issues: SonarIssue[] = Array.from({ length: 40 }, (_, index) => ({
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
      issues: issues.slice(0, 39),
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
    expect(lines.find((line) => line.includes('usable issue queue'))).toContain('only 39');
    expect(run.mock.calls.filter(([, args]) => args[0] === 'test')).toHaveLength(1);
  });

  it('fails unsupported power and restart checks instead of assuming a safe PC', async () => {
    const { dependencies } = fixture({ platform: 'linux' });
    const results = await performPreflight(dependencies);

    expect(results.find((result) => result.name === 'AC power')).toMatchObject({ passed: false });
    expect(results.find((result) => result.name === 'Windows restart')).toMatchObject({ passed: false });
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
});
