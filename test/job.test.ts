import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OmegaRuntime, ProviderRegistry } from '@future-agi/omega-core';
import { scriptedModel } from '@future-agi/omega-core/testing';
import { CrewAgents, CREW_MODEL, FINAL_MODEL, type ScoutBrief } from '../src/agents.js';
import { runJob, runJobTry, type JobOptions, type JobTools } from '../src/job.js';
import { RunLogger } from '../src/log.js';
import type { SonarClient } from '../src/sonar.js';
import { Store } from '../src/store.js';

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'night job '));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const brief: ScoutBrief = {
  key: 'issue-1',
  rule: 'javascript:S3923',
  component: 'project:src/a.ts',
  path: 'src/a.ts',
  line: 3,
  message: 'Duplicate branches',
  brief: 'Fix only the duplicated branch in src/a.ts.',
};

function fixture(
  toolOverrides: Partial<JobTools> = {},
  modelTurns: { review?: (string | Error)[]; final?: (string | Error)[] } = {},
) {
  const reviewModel = scriptedModel({
    id: `bedrock:${CREW_MODEL}`,
    turns: modelTurns.review ?? ['{"verdict":"no-objection","reasons":[]}'],
  });
  const finalModel = scriptedModel({
    id: `bedrock:${FINAL_MODEL}`,
    turns: modelTurns.final ?? ['{"verdict":"no-objection","reasons":[]}'],
  });
  const providers = new ProviderRegistry().register(reviewModel).register(finalModel);
  const runtime = new OmegaRuntime({ providers });
  const agents = new CrewAgents(runtime, providers);
  const pullRequest = { number: 7, url: 'https://example.test/pr/7', isDraft: true };
  const baseTools: JobTools = {
    prepare: vi.fn().mockResolvedValue({ worktree: join(directory, 'work tree'), branch: 'night/javascript-S3923', baseBranch: 'master' }),
    fix: vi.fn().mockResolvedValue({ status: 'success', exitCode: 0, output: '', model: 'model', tokenCounts: undefined, costUsd: undefined, process: undefined }),
    commit: vi.fn().mockResolvedValue({ commitSha: 'sha-one', createdCommit: true, changedFiles: ['src/a.ts'] }),
    test: vi.fn().mockResolvedValue({ exitCode: 0, output: '' }),
    confirm: vi.fn().mockResolvedValue({ status: 'confirmed', reason: undefined, beforeFindings: [], afterFindings: [], newFindings: [] }),
    publish: vi.fn().mockResolvedValue({ commitSha: 'sha-one', createdCommit: false, changedFiles: ['src/a.ts'], pullRequest }),
    gate: vi.fn().mockResolvedValue({ status: 'passed', commit: 'sha-one', analysisId: 'analysis-1', conditions: [] }),
    ready: vi.fn().mockResolvedValue(undefined),
  };
  const options: JobOptions = {
    runtime,
    agents,
    store: new Store(directory),
    logger: new RunLogger({ filePath: join(directory, 'night.log') }),
    repo: {
      sourceRepo: directory,
      worktreeRoot: directory,
      issueKey: 'javascript-S3923',
      configuredFork: 'owner/fork',
      baseBranch: 'master',
    },
    tirion: {
      resultFile: join(directory, 'result.json'),
      processRecordFile: join(directory, 'process.json'),
      timeoutSeconds: 30,
      providerProfile: 'profile',
      model: 'model',
    },
    sonar: { waitForQualityGate: vi.fn() } as unknown as SonarClient,
    projectKey: 'project',
    tools: { ...baseTools, ...toolOverrides },
    sleep: vi.fn().mockResolvedValue(undefined),
  };
  return { options, tools: options.tools as JobTools, reviewModel, finalModel, pullRequest };
}

describe('Omega job workflow', () => {
  it('runs all nine steps and marks ready only with complete evidence', async () => {
    const { options, tools, reviewModel, finalModel } = fixture();

    const result = await runJob(brief, options);

    expect(result).toMatchObject({ status: 'ready', commitSha: 'sha-one' });
    expect(tools.ready).toHaveBeenCalledWith(options.repo, 7);
    for (const name of ['prepare', 'fix', 'commit', 'test', 'confirm', 'publish', 'gate'] as const) {
      expect(tools[name]).toHaveBeenCalled();
    }
    expect((await options.store.loadCheckpoint('issue-1:try-1'))?.checkpoint).toMatchObject({ phase: 'finished' });
    expect((await options.store.loadFinishedJob('issue-1'))?.result).toMatchObject({ status: 'ready' });
    const log = await readFile(join(directory, 'night.log'), 'utf8');
    expect(log).toContain('Scout');
    expect(log).toContain('Verifier');
    expect(JSON.stringify(reviewModel.requests)).toContain('issue-1:try-1:review');
    expect(JSON.stringify(finalModel.requests)).toContain('issue-1:try-1:final');
  });

  it('resumes a failed fix without repeating prepare and reuses its idempotency key', async () => {
    let attempts = 0;
    const { options, tools } = fixture({
      fix: vi.fn().mockImplementation(() => {
        attempts += 1;
        if (attempts === 1) throw new Error('simulated crash');
        return Promise.resolve({ status: 'success', exitCode: 0, output: '', model: 'model', tokenCounts: undefined, costUsd: undefined, process: undefined });
      }),
    });

    expect((await runJobTry(brief, 1, [], options)).status).toBe('dropped');
    expect((await runJobTry(brief, 1, [], options)).status).toBe('ready');

    expect(tools.prepare).toHaveBeenCalledTimes(1);
    expect(tools.fix).toHaveBeenCalledTimes(2);
    expect(tools.commit).toHaveBeenCalledTimes(1);
    expect((await options.store.loadCheckpoint('issue-1:try-1'))?.checkpoint).toMatchObject({ phase: 'finished' });
  });

  it('hands test rejection reasons to one new workflow try', async () => {
    const prompts: string[] = [];
    const { options, tools } = fixture({
      fix: vi.fn().mockImplementation((input: { prompt: string }) => {
        prompts.push(input.prompt);
        return Promise.resolve({ status: 'success', exitCode: 0, output: '', model: 'model', tokenCounts: undefined, costUsd: undefined, process: undefined });
      }),
      test: vi.fn()
        .mockResolvedValueOnce({ exitCode: 1, output: 'test failed' })
        .mockResolvedValueOnce({ exitCode: 0, output: '' }),
    });

    const result = await runJob(brief, options);

    expect(result.status).toBe('ready');
    expect(tools.prepare).toHaveBeenCalledTimes(2);
    expect(tools.test).toHaveBeenCalledTimes(2);
    expect(prompts[1]).toContain('test failed');
    expect(tools.ready).toHaveBeenCalledTimes(1);
    expect(await options.store.loadCheckpoint('issue-1:try-2')).toBeDefined();
    expect(await readFile(join(directory, 'night.log'), 'utf8')).toContain('test failed');
  });

  it('waits for an outage on the same try instead of consuming another try', async () => {
    const { options, tools } = fixture({
      test: vi.fn()
        .mockRejectedValueOnce(new Error('503 outage'))
        .mockResolvedValueOnce({ exitCode: 0, output: '' }),
    });

    const result = await runJobTry(brief, 1, [], options);

    expect(result.status).toBe('ready');
    expect(options.sleep).toHaveBeenCalledWith(60_000);
    expect(tools.test).toHaveBeenCalledTimes(2);
    expect(tools.prepare).toHaveBeenCalledTimes(1);
    expect(await options.store.loadCheckpoint('issue-1:try-2')).toBeUndefined();
  });

  it('keeps the PR as a draft when the final model cannot run', async () => {
    const { options, tools } = fixture({}, { final: [new Error('authentication failed')] });
    const result = await runJob(brief, options);

    expect(result).toMatchObject({ status: 'final-check-not-done', rejectedBy: 'final' });
    expect(tools.ready).not.toHaveBeenCalled();
    expect((await options.store.loadFinishedJob('issue-1'))?.result).toMatchObject({ status: 'final-check-not-done' });
  });

  it('treats a final-provider outage as not done rather than waiting forever', async () => {
    const { options, tools } = fixture({}, { final: [new Error('503 provider outage')] });
    const result = await runJob(brief, options);

    expect(result.status).toBe('final-check-not-done');
    expect(tools.ready).not.toHaveBeenCalled();
    expect(options.sleep).not.toHaveBeenCalled();
  });
});
