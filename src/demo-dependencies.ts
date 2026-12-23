import { appendFileSync, existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { OmegaRuntime, ProviderRegistry } from '@future-agi/omega-core';
import { scriptedModel } from '@future-agi/omega-core/testing';
import { CrewAgents, CREW_MODEL, FINAL_MODEL, type ScoutBrief } from './agents.js';
import { buildChildEnv } from './child-env.js';
import { configuredSecrets } from './config.js';
import { confirmRuleChange } from './confirm.js';
import {
  RunLogger,
  redactSecrets,
  redactText,
  type LogLevel,
  type LoggerOptions,
} from './log.js';
import type { CrewDependencyContext } from './main.js';
import { runCommand } from './process.js';
import { commitChanges, defaultNpmProgram, prepareWorktree } from './repo.js';
import { atomicWriteFile } from './store.js';

export const DEMO_ISSUE_KEY = 'demo-S3923';
export const DEMO_RUN_ID = `${DEMO_ISSUE_KEY}:try-1`;
export const DEMO_BRIEF: ScoutBrief = {
  key: DEMO_ISSUE_KEY,
  rule: 'javascript:S3923',
  component: 'demo-project:src/a.js',
  path: 'src/a.js',
  line: 2,
  message: 'Remove the duplicated if/else branches.',
  brief: 'Keep the return value and remove the identical branches in src/a.js.',
};

export const SAMPLE_BEFORE = `export function describeValue(value) {
  if (value) {
    return 'value';
  } else {
    return 'value';
  }
}
`;

export const SAMPLE_AFTER = `export function describeValue(value) {
  return 'value';
}
`;

export interface DemoEvent {
  readonly event: string;
  readonly attempt: number;
  readonly step?: string;
  readonly phase?: string;
  readonly exitCode?: number | null;
  readonly signal?: NodeJS.Signals | null;
  readonly timedOut?: boolean;
  readonly killRequested?: boolean;
  readonly duringFix?: boolean;
  readonly recordedAt?: string;
}

export function demoLine(line: string): string {
  return line === 'DEMO' || line.startsWith('DEMO ') ? line : `DEMO ${line}`;
}

export function appendDemoEvent(directory: string, event: DemoEvent): void {
  appendFileSync(
    join(directory, 'events.jsonl'),
    `${JSON.stringify({ ...event, recordedAt: new Date().toISOString() })}\n`,
    { encoding: 'utf8', mode: 0o600 },
  );
}

/** RunLogger's public API with the DEMO prefix in both the file and the mirror. */
export class DemoLogger extends RunLogger {
  readonly #options: LoggerOptions;
  #filePath: string;

  constructor(options: LoggerOptions) {
    super(options);
    this.#options = options;
    this.#filePath = options.filePath;
  }

  override setFilePath(filePath: string): void {
    super.setFilePath(filePath);
    this.#filePath = filePath;
  }

  override write(level: LogLevel, message: string, fields: Record<string, unknown> = {}): void {
    const secrets = this.#options.secrets ?? [];
    const entry = {
      timestamp: (this.#options.now?.() ?? new Date()).toISOString(),
      level,
      message: redactText(message, secrets),
      fields: redactSecrets(fields, secrets),
    };
    const line = demoLine(JSON.stringify(entry));
    appendFileSync(this.#filePath, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
    this.#options.mirror?.(line);
  }
}

function mirrorLog(line: string): void {
  const entry = JSON.parse(line.slice('DEMO '.length)) as { level: string; message: string };
  console.log(demoLine(`${entry.level}: ${entry.message}`));
}

function scriptedVerdict(step: 'review' | 'final', record: (step: string) => void) {
  return scriptedModel({
    id: `bedrock:${step === 'review' ? CREW_MODEL : FINAL_MODEL}`,
    turns: [() => {
      record(step);
      return '{"verdict":"no-objection","reasons":[]}';
    }],
  });
}

export function createCrewDependencies(
  context: Pick<CrewDependencyContext, 'config' | 'environment'>,
) {
  const directory = context.environment['DEMO_DIRECTORY'];
  if (directory === undefined || directory === '') throw new Error('DEMO_DIRECTORY is required.');
  const attempt = Number(context.environment['DEMO_PROCESS_ATTEMPT'] ?? '1');
  const record = (step: string, phase = 'started'): void => {
    appendDemoEvent(directory, { event: 'step', attempt, step, phase });
  };
  const logger = new DemoLogger({
    filePath: join(context.config.runsDirectory, 'night.log'),
    secrets: configuredSecrets(context.config),
    mirror: mirrorLog,
  });
  const providers = new ProviderRegistry()
    .register(scriptedVerdict('review', record))
    .register(scriptedVerdict('final', record));
  const agents = new CrewAgents(new OmegaRuntime({ providers }), providers);
  const marker = join(directory, 'fix-middle.marker');
  const pullRequest = { number: 7, url: 'https://example.test/pr/7', isDraft: true };

  const tools = {
    prepare: async (options: Parameters<typeof prepareWorktree>[0]) => {
      record('prepare');
      return await prepareWorktree(options);
    },
    fix: async (options: { worktree: string; model: string }) => {
      record('fix');
      await writeFile(join(options.worktree, 'src', 'a.js'), SAMPLE_AFTER, 'utf8');
      if (!existsSync(marker)) {
        await atomicWriteFile(marker, '{"status":"middle of fix"}\n');
        record('fix', 'middle');
        // Keep the fix active until SIGKILL; reject eventually if the parent fails to kill it.
        await new Promise<never>((_resolve, reject) => {
          setTimeout(() => { reject(new Error('The Tirion stand-in was not killed within 15 seconds.')); }, 15_000);
        });
      }
      return {
        status: 'success' as const,
        exitCode: 0,
        output: '',
        model: options.model,
        tokenCounts: undefined,
        costUsd: undefined,
        process: undefined,
      };
    },
    commit: async (options: Parameters<typeof commitChanges>[0]) => {
      record('commit');
      return await commitChanges(options);
    },
    test: async (worktree: string) => {
      record('test');
      const result = await runCommand(defaultNpmProgram(), ['test'], {
        cwd: worktree,
        env: buildChildEnv('test', context.environment),
        timeoutMs: 20_000,
      });
      return { exitCode: result.exitCode, output: `${result.stdout}${result.stderr}` };
    },
    confirm: async (
      rule: string,
      beforeFile: string,
      afterFile: string,
      issueLine: number,
      beforeContents: string,
    ) => {
      record('confirm');
      return await confirmRuleChange({
        rule,
        beforeFile,
        beforeContents,
        afterFile,
        issueLine,
        environment: context.environment,
      });
    },
    publish: async (options: Parameters<typeof commitChanges>[0]) => {
      record('publish');
      const committed = await commitChanges(options);
      await atomicWriteFile(join(directory, 'github.json'), `${JSON.stringify(pullRequest, null, 2)}\n`);
      return { ...committed, pullRequest };
    },
    gate: async (_projectKey: string, commit: string, _pullRequest: string) => {
      record('gate');
      return { status: 'passed' as const, commit, analysisId: 'demo-analysis', conditions: [] };
    },
    ready: async (_options: Parameters<typeof commitChanges>[0], _pullRequestNumber: number) => {
      record('record');
      await atomicWriteFile(
        join(directory, 'github.json'),
        `${JSON.stringify({ ...pullRequest, isDraft: false }, null, 2)}\n`,
      );
    },
  };

  const scout = async (
    _sonar: unknown,
    _projectKey: string,
    isKnown: (issueKey: string) => boolean | Promise<boolean>,
  ): Promise<ScoutBrief[]> => {
    const finished = await isKnown(DEMO_ISSUE_KEY);
    if (finished && context.environment['DEMO_STOP_AFTER_READY'] === '1') {
      process.emit('SIGTERM');
    }
    return finished ? [] : [DEMO_BRIEF];
  };

  return { logger, agents, tools, scout };
}
