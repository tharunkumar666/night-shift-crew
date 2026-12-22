import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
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
  readonly beforeContents?: string;
  readonly afterFile: string;
  readonly issueLine: number;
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

/** Rules SonarQube takes from eslint-plugin-unicorn. On Showdown's source both report the same lines. */
const UNICORN_RULES: Readonly<Record<string, readonly [string, unknown]>> = {
  S7767: ['unicorn/prefer-math-trunc', 'error'],
  S7773: ['unicorn/prefer-number-properties', ['error', { checkInfinity: false, checkNaN: true }]],
};

function eslintRuleFor(sonarRule: string): string | undefined {
  const match = /^(?:javascript|typescript):(S\d+)$/i.exec(sonarRule);
  if (match === null) return undefined;
  const sonarKey = match[1]!.toUpperCase();
  const unicornRule = UNICORN_RULES[sonarKey];
  if (unicornRule !== undefined) return unicornRule[0];
  for (const [name, rule] of Object.entries(plugin.rules ?? {})) {
    const url = rule.meta?.docs?.url;
    if (typeof url === 'string' && url.includes(`/rspec/${sonarKey}`)) {
      return `sonarjs/${name}`;
    }
  }
  return undefined;
}

export function supportsSonarRule(rule: string): boolean {
  return eslintRuleFor(rule) !== undefined;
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

function unchangedLineMap(beforeText: string, afterText: string): Map<number, number> {
  const before = beforeText.split(/\r?\n/);
  const after = afterText.split(/\r?\n/);
  const width = after.length + 1;
  const table = new Uint32Array((before.length + 1) * width);
  for (let left = before.length - 1; left >= 0; left -= 1) {
    for (let right = after.length - 1; right >= 0; right -= 1) {
      const index = left * width + right;
      table[index] = before[left] === after[right]
        ? table[(left + 1) * width + right + 1]! + 1
        : Math.max(table[(left + 1) * width + right]!, table[left * width + right + 1]!);
    }
  }

  const mapping = new Map<number, number>();
  let left = 0;
  let right = 0;
  while (left < before.length && right < after.length) {
    if (before[left] === after[right]) {
      mapping.set(left + 1, right + 1);
      left += 1;
      right += 1;
    } else if (table[(left + 1) * width + right]! >= table[left * width + right + 1]!) {
      left += 1;
    } else {
      right += 1;
    }
  }
  return mapping;
}

function newFindings(
  before: readonly RuleFinding[],
  after: readonly RuleFinding[],
  lineMap: ReadonlyMap<number, number>,
): RuleFinding[] {
  const afterToBefore = new Map([...lineMap].map(([beforeLine, afterLine]) => [afterLine, beforeLine]));
  const remaining = new Map<string, number>();
  for (const finding of before) {
    const key = `${finding.line}\0${finding.ruleId ?? ''}\0${finding.message}`;
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  const added: RuleFinding[] = [];
  for (const finding of after) {
    const beforeLine = afterToBefore.get(finding.line);
    const key = `${beforeLine ?? ''}\0${finding.ruleId ?? ''}\0${finding.message}`;
    const count = beforeLine === undefined ? 0 : remaining.get(key) ?? 0;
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
    // Our config is the older style. Without this, ESLint switches style when the target has eslint.config.js.
    env: { ...buildChildEnv('test', options.environment), ESLINT_USE_FLAT_CONFIG: 'false' },
    timeoutMs: 120_000,
  });
  if (report.exitCode !== 0 && report.exitCode !== 1) {
    throw new Error(`ESLint could not check ${filePath}: ${combinedOutput(report).trim()}`);
  }
  return findingsFrom(report.stdout);
}

/** Prove a fix twice without modifying either file or honoring inline suppression comments. */
export async function confirmRuleChange(options: ConfirmOptions): Promise<ConfirmationResult> {
  if (!Number.isInteger(options.issueLine) || options.issueLine <= 0) {
    throw new Error('issueLine must be a positive integer.');
  }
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
    plugins: ['sonarjs', 'unicorn'],
    settings: recommended?.settings ?? {},
    rules: {
      ...recommended?.rules,
      ...(eslintRule.startsWith('sonarjs/') ? { [eslintRule]: 'error' } : {}),
      ...Object.fromEntries(Object.values(UNICORN_RULES)),
    },
  };
  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'night confirm '));
  const configPath = join(temporaryDirectory, 'eslint config.json');
  try {
    await writeFile(configPath, JSON.stringify(config));
    const [beforeText, afterText] = await Promise.all([
      options.beforeContents === undefined
        ? readFile(options.beforeFile, 'utf8')
        : Promise.resolve(options.beforeContents),
      readFile(options.afterFile, 'utf8'),
    ]);
    const beforeLintFile = options.beforeContents === undefined
      ? options.beforeFile
      : join(temporaryDirectory, `before${extname(options.beforeFile)}`);
    if (options.beforeContents !== undefined) {
      await writeFile(beforeLintFile, options.beforeContents);
    }
    const lineMap = unchangedLineMap(beforeText, afterText);
    const afterToBefore = new Map([...lineMap].map(([beforeLine, afterLine]) => [afterLine, beforeLine]));
    const before = await lintFile(beforeLintFile, configPath, options);
    const after = await lintFile(options.afterFile, configPath, options);
    const beforeTarget = before.filter((finding) => finding.ruleId === eslintRule);
    const afterTarget = after.filter((finding) => finding.ruleId === eslintRule);

    if (!beforeTarget.some((finding) => finding.line === options.issueLine)) {
      return result('not-confirmed', 'before-not-flagged', options.rule, eslintRule, before, after);
    }
    if (afterTarget.some((finding) => afterToBefore.get(finding.line) === options.issueLine)) {
      return result('not-confirmed', 'after-still-flagged', options.rule, eslintRule, before, after);
    }
    const added = newFindings(before, after, lineMap);
    if (added.length > 0) {
      return result('not-confirmed', 'new-findings', options.rule, eslintRule, before, after, added);
    }
    return result('confirmed', undefined, options.rule, eslintRule, before, after);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}
