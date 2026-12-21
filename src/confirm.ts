import { createRequire } from 'node:module';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildChildEnv } from './child-env.js';
import type { Environment } from './config.js';
import { combinedOutput, runCommand, type CommandSpec } from './process.js';

export interface RuleFinding {
  readonly ruleId: string | null;
  readonly message: string;
  readonly line: number;
  readonly column: number;
}

export type ConfirmationReason =
  | 'unsupported-rule'
  | 'before-not-flagged'
  | 'after-still-flagged'
  | 'new-findings';

export interface ConfirmationResult {
  readonly status: 'confirmed' | 'not-confirmed' | 'cannot check';
  readonly reason: ConfirmationReason | undefined;
  readonly rule: string;
  readonly eslintRule: string | undefined;
  readonly beforeFindings: readonly RuleFinding[];
  readonly afterFindings: readonly RuleFinding[];
  readonly newFindings: readonly RuleFinding[];
}

export interface ConfirmOptions {
  readonly rule: string;
  readonly beforeFile: string;
  readonly afterFile: string;
  readonly environment?: Environment;
  readonly eslint?: CommandSpec;
}

interface SonarRule {
  readonly meta?: {
    readonly docs?: {
      readonly url?: unknown;
    };
  };
}

interface SonarPlugin {
  readonly rules?: Record<string, SonarRule>;
  readonly configs?: {
    readonly 'recommended-legacy'?: {
      readonly rules?: Record<string, string>;
      readonly settings?: Record<string, unknown>;
    };
  };
}

const require = createRequire(import.meta.url);
const plugin = require('eslint-plugin-sonarjs') as SonarPlugin;
const pluginPackage = dirname(require.resolve('eslint-plugin-sonarjs/package.json'));
const eslintPackage = dirname(require.resolve('eslint/package.json'));
const DEFAULT_ESLINT: CommandSpec = {
  executable: process.execPath,
  prefixArgs: [join(eslintPackage, 'bin', 'eslint.js')],
};

function eslintRuleFor(sonarRule: string): string | undefined {
  const match = /^(?:javascript|typescript):(S\d+)$/i.exec(sonarRule);
  if (match === null) return undefined;
  const sonarKey = match[1]!.toUpperCase();
  for (const [name, rule] of Object.entries(plugin.rules ?? {})) {
    const url = rule.meta?.docs?.url;
    if (typeof url === 'string' && url.includes(`/rspec/${sonarKey}`)) {
      return `sonarjs/${name}`;
    }
  }
  return undefined;
}

function findingsFrom(stdout: string): RuleFinding[] {
  const reports: unknown = JSON.parse(stdout);
  if (!Array.isArray(reports)) throw new Error('ESLint returned an invalid report.');
  const messages = (reports[0] as { messages?: unknown } | undefined)?.messages;
  if (!Array.isArray(messages)) return [];
  return messages.map((value) => {
    const message = value as { ruleId?: unknown; message?: unknown; line?: unknown; column?: unknown };
    return {
      ruleId: typeof message.ruleId === 'string' ? message.ruleId : null,
      message: typeof message.message === 'string' ? message.message : '',
      line: typeof message.line === 'number' ? message.line : 0,
      column: typeof message.column === 'number' ? message.column : 0,
    };
  });
}

function newFindings(before: readonly RuleFinding[], after: readonly RuleFinding[]): RuleFinding[] {
  const remaining = new Map<string, number>();
  for (const finding of before) {
    const key = `${finding.ruleId ?? ''}\0${finding.message}`;
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  const added: RuleFinding[] = [];
  for (const finding of after) {
    const key = `${finding.ruleId ?? ''}\0${finding.message}`;
    const count = remaining.get(key) ?? 0;
    if (count === 0) added.push(finding);
    else remaining.set(key, count - 1);
  }
  return added;
}

function result(
  status: ConfirmationResult['status'],
  reason: ConfirmationReason | undefined,
  rule: string,
  eslintRule: string | undefined,
  beforeFindings: readonly RuleFinding[] = [],
  afterFindings: readonly RuleFinding[] = [],
  added: readonly RuleFinding[] = [],
): ConfirmationResult {
  return { status, reason, rule, eslintRule, beforeFindings, afterFindings, newFindings: added };
}

async function lintFile(
  filePath: string,
  configPath: string,
  options: ConfirmOptions,
): Promise<RuleFinding[]> {
  const report = await runCommand(options.eslint ?? DEFAULT_ESLINT, [
    '--no-eslintrc',
    '--config', configPath,
    '--resolve-plugins-relative-to', dirname(pluginPackage),
    '--no-ignore',
    '--no-inline-config',
    '--format', 'json',
    '--', filePath,
  ], {
    cwd: dirname(filePath),
    env: buildChildEnv('test', options.environment),
  });
  if (report.exitCode !== 0 && report.exitCode !== 1) {
    throw new Error(`ESLint could not check ${filePath}: ${combinedOutput(report).trim()}`);
  }
  return findingsFrom(report.stdout);
}

/** Prove a fix twice without modifying either file or honoring inline suppression comments. */
export async function confirmRuleChange(options: ConfirmOptions): Promise<ConfirmationResult> {
  const eslintRule = eslintRuleFor(options.rule);
  if (eslintRule === undefined) {
    return result('cannot check', 'unsupported-rule', options.rule, undefined);
  }

  const recommended = plugin.configs?.['recommended-legacy'];
  const config = {
    parser: require.resolve('@typescript-eslint/parser'),
    parserOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      ecmaFeatures: { jsx: true },
    },
    plugins: ['sonarjs'],
    settings: recommended?.settings ?? {},
    rules: {
      ...recommended?.rules,
      [eslintRule]: 'error',
    },
  };
  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'night confirm '));
  const configPath = join(temporaryDirectory, 'eslint config.json');
  try {
    await writeFile(configPath, JSON.stringify(config));
    const before = await lintFile(options.beforeFile, configPath, options);
    const after = await lintFile(options.afterFile, configPath, options);
    const beforeTarget = before.filter((finding) => finding.ruleId === eslintRule);
    const afterTarget = after.filter((finding) => finding.ruleId === eslintRule);

    if (beforeTarget.length === 0) {
      return result('not-confirmed', 'before-not-flagged', options.rule, eslintRule, before, after);
    }
    if (afterTarget.length > 0) {
      return result('not-confirmed', 'after-still-flagged', options.rule, eslintRule, before, after);
    }
    const added = newFindings(before, after);
    if (added.length > 0) {
      return result('not-confirmed', 'new-findings', options.rule, eslintRule, before, after, added);
    }
    return result('confirmed', undefined, options.rule, eslintRule, before, after);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}
