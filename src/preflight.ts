import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createBedrockProvider, type ModelProvider, type ModelRequest } from '@future-agi/omega-core';
import { createAgentSpecs, selectScoutIssues } from './agents.js';
import { buildChildEnv } from './child-env.js';
import {
  configuredSecrets,
  loadConfig,
  type CrewConfig,
  type Environment,
} from './config.js';
import { redactText } from './log.js';
import { runCommand, type CommandSpec } from './process.js';
import { defaultNpmProgram } from './repo.js';
import { SonarClient, type SonarIssue } from './sonar.js';
import { withTirionSettingsPath } from './tirion.js';

export interface PreflightDependencies {
  readonly config: CrewConfig;
  readonly environment?: Environment;
  readonly run?: typeof runCommand;
  readonly sonar?: Pick<SonarClient, 'searchIssues'>;
  readonly crewModel?: ModelProvider;
  readonly platform?: NodeJS.Platform;
}

export interface PreflightCheckResult {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}

/** Enough for our night on Showdown, which had 33 on Dec 22. MIN_USABLE_ISSUES changes it. */
const DEFAULT_MIN_USABLE_ISSUES = 32;

function minUsableIssues(environment: Environment): number {
  const raw = environment['MIN_USABLE_ISSUES']?.trim();
  if (raw === undefined || raw === '') return DEFAULT_MIN_USABLE_ISSUES;
  if (!/^[1-9]\d{0,5}$/.test(raw)) {
    throw new Error('Environment variable MIN_USABLE_ISSUES must be a positive integer.');
  }
  return Number(raw);
}

const GH: CommandSpec = { executable: 'gh' };
const TIRION: CommandSpec = { executable: 'tirion' };
const POWERSHELL: CommandSpec = {
  executable: 'powershell.exe',
  prefixArgs: ['-NoProfile', '-NonInteractive', '-Command'],
};

const POWER_SCRIPT = "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SystemInformation]::PowerStatus.PowerStatus";
const RESTART_SCRIPT = [
  "$pending = (Test-Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Component Based Servicing\\RebootPending')",
  " -or (Test-Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\WindowsUpdate\\Auto Update\\RebootRequired')",
  '; $session = Get-ItemProperty',
  " 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager'",
  ' -Name PendingFileRenameOperations -ErrorAction SilentlyContinue',
  "; if ($null -ne $session.PendingFileRenameOperations) { $pending = $true }",
  "; if ($pending) { 'pending' } else { 'clear' }",
].join('');

function commandFailure(name: string): Error {
  return new Error(`${name} did not answer successfully.`);
}

async function checkedCommand(
  run: typeof runCommand,
  spec: CommandSpec,
  args: readonly string[],
  name: string,
  environment: Environment,
  program: 'github' | 'tirion' | 'test',
  cwd?: string,
  timeoutMs = 30_000,
) {
  const result = await run(spec, args, {
    env: buildChildEnv(program, environment),
    timeoutMs,
    ...(cwd === undefined ? {} : { cwd }),
  });
  if (result.timedOut || result.exitCode !== 0) throw commandFailure(name);
  return result.stdout;
}

async function defaultCrewModel(config: CrewConfig, environment: Environment): Promise<ModelProvider> {
  const modelEnvironment = buildChildEnv('omega', environment);
  return createBedrockProvider({
    model: config.models.crew,
    id: `bedrock:${config.models.crew}`,
    env: modelEnvironment,
  });
}

async function answerCrewModel(model: ModelProvider, config: CrewConfig): Promise<void> {
  const agent = createAgentSpecs(config.models.crew, config.models.finalReview).scout;
  const request = {
    agent,
    messages: [{ role: 'user', content: 'Reply with OK only.' }],
    tools: [],
    modalities: ['text'],
  } as unknown as ModelRequest;
  await model.generate(request);
}

async function answerTirion(config: CrewConfig, environment: Environment, run: typeof runCommand): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'night preflight '));
  try {
    await checkedCommand(run, TIRION, [
      '--prompt', 'Reply with OK only. Do not edit files.',
      '--cd', directory,
      '--access', 'workspace',
      '--prompt-permission-mode', 'fail-on-ask',
      '--timeout', '120',
      '--result-file', join(directory, 'result.json'),
      '--build-provider-profile', config.run.providerProfile,
      '--build-base-model', config.models.tirion,
    ], 'Tirion', withTirionSettingsPath(environment), 'tirion', directory, 120_000);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function performPreflight(
  dependencies: PreflightDependencies,
): Promise<PreflightCheckResult[]> {
  const { config } = dependencies;
  const environment = dependencies.environment ?? process.env;
  const minimumIssues = minUsableIssues(environment);
  const run = dependencies.run ?? runCommand;
  const platform = dependencies.platform ?? process.platform;
  const sonar = dependencies.sonar ?? new SonarClient({
    hostUrl: config.sonar.hostUrl,
    ...(config.sonar.token === undefined ? {} : { token: config.sonar.token }),
  });
  let issueRequest: Promise<SonarIssue[]> | undefined;
  const issues = (): Promise<SonarIssue[]> => {
    issueRequest ??= (async () => {
      if (config.sonar.projectKey === undefined) throw new Error('SONAR_PROJECT_KEY is not configured.');
      return await sonar.searchIssues({ projectKey: config.sonar.projectKey });
    })();
    return issueRequest;
  };

  const checks: readonly (() => Promise<string>)[] = [
    async () => {
      await checkedCommand(run, GH, ['api', 'user', '--jq', '.login'], 'GitHub', environment, 'github');
      return 'answered';
    },
    async () => {
      await issues();
      return 'answered';
    },
    async () => {
      await answerTirion(config, environment, run);
      return 'headless prompt answered';
    },
    async () => {
      const model = dependencies.crewModel ?? await defaultCrewModel(config, environment);
      await answerCrewModel(model, config);
      return 'answered';
    },
    async () => {
      if (config.target.sourceRepo === undefined) throw new Error('TARGET_REPO is not configured.');
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const result = await run(defaultNpmProgram(), ['test'], {
          cwd: config.target.sourceRepo,
          env: buildChildEnv('test', environment),
          timeoutMs: 120_000,
        });
        if (result.timedOut || result.exitCode !== 0) {
          throw new Error(`target tests failed on run ${attempt} of 3.`);
        }
      }
      return '3 consecutive passes';
    },
    async () => {
      const selected = selectScoutIssues(await issues());
      if (selected.length < minimumIssues) throw new Error(`only ${selected.length} usable issues; ${minimumIssues} required.`);
      return `${selected.length} usable issues after Scout filtering`;
    },
    async () => {
      if (platform !== 'win32') throw new Error('AC power can only be verified on Windows.');
      const output = await checkedCommand(
        run, POWERSHELL, [POWER_SCRIPT], 'AC power check', environment, 'test',
      );
      if (output.trim() !== 'Online') throw new Error('the PC is not on AC power.');
      return 'AC power connected';
    },
    async () => {
      if (platform !== 'win32') throw new Error('Windows restart status can only be checked on Windows.');
      const output = await checkedCommand(
        run, POWERSHELL, [RESTART_SCRIPT], 'Windows restart check', environment, 'test',
      );
      if (output.trim() !== 'clear') throw new Error('a Windows restart is pending.');
      return 'no restart pending';
    },
  ];
  const names = [
    'GitHub',
    'SonarQube',
    'Tirion',
    'crew model',
    'target tests (3 consecutive runs)',
    `usable issue queue (minimum ${minimumIssues})`,
    'AC power',
    'Windows restart',
  ] as const;
  const results: PreflightCheckResult[] = [];
  for (const [index, check] of checks.entries()) {
    const name = names[index]!;
    try {
      results.push({ name, passed: true, detail: await check() });
    } catch (error) {
      results.push({
        name,
        passed: false,
        detail: redactText(error instanceof Error ? error.message : String(error), configuredSecrets(config)),
      });
    }
  }
  return results;
}

export async function runPreflight(
  dependencies: PreflightDependencies,
  print: (line: string) => void = console.log,
): Promise<number> {
  const results = await performPreflight(dependencies);
  for (const result of results) {
    print(`${result.passed ? 'PASS' : 'FAIL'} ${result.name}: ${redactText(
      result.detail,
      configuredSecrets(dependencies.config),
    )}`);
  }
  return results.every((result) => result.passed) ? 0 : 1;
}

export async function preflightMain(environment: Environment = process.env): Promise<number> {
  try {
    try {
      process.loadEnvFile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return await runPreflight({ config: loadConfig(environment), environment });
  } catch (error) {
    console.error(`FAIL configuration: ${redactText(error instanceof Error ? error.message : String(error))}`);
    return 1;
  }
}

const entrypoint = process.argv[1];
if (entrypoint !== undefined && import.meta.url === pathToFileURL(resolve(entrypoint)).href) {
  process.exitCode = await preflightMain();
}
