import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OmegaRuntime, ProviderRegistry } from '@future-agi/omega-core';
import { scriptedModel } from '@future-agi/omega-core/testing';
import { CrewAgents, CREW_MODEL, FINAL_MODEL, type ScoutBrief } from '../src/agents.js';
import { FIX_STEP_INSTRUCTIONS, JobStoppedError, runJob, runJobTry, type JobOptions, type JobTools } from '../src/job.js';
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
    diff: vi.fn().mockResolvedValue({
      files: [{ path: 'src/a.ts', status: 'M', added: 1, deleted: 0, unified: 'diff --git a/src/a.ts b/src/a.ts\n-old line\n+new line', after: 'function whole(file) {}' }],
      changedLines: 2,
    }),
    showBase: vi.fn().mockResolvedValue('line one\nline two\noriginal issue\nline four\nline five'),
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
    expect(JSON.stringify(reviewModel.requests)).toContain('diff --git a/src/a.ts');
    expect(JSON.stringify(reviewModel.requests)).toContain('Duplicate branches');
    expect(JSON.stringify(finalModel.requests)).toContain('diff --git a/src/a.ts');
    expect(JSON.stringify(finalModel.requests)).toContain('Duplicate branches');
    expect(JSON.stringify(finalModel.requests)).toContain('issue-1:try-1:final');
    expect(JSON.stringify(reviewModel.requests)).toContain('function whole(file) {}');
    expect(JSON.stringify(finalModel.requests)).toContain('function whole(file) {}');
  });

  it('uses the stronger model for a second try and for hard rules', async () => {
    const failed = { status: 'failed', exitCode: 1, output: 'permission denied', model: 'm', tokenCounts: undefined, costUsd: undefined, process: undefined };
    const easy = fixture({ fix: vi.fn().mockResolvedValue(failed) });
    expect(await runJob(brief, { ...easy.options, strongModel: 'strong' })).toMatchObject({
      status: 'dropped', rejectedBy: 'fix', reasons: ['Tirion failed: permission denied'],
    });
    const models = (tools: JobTools) => vi.mocked(tools.fix).mock.calls.map(([input]) => input.model);
    expect(models(easy.tools)).toEqual([easy.options.tirion.model, 'strong']);

    const hard = fixture();
    await runJob({ ...brief, key: 'issue-2', rule: 'javascript:S8786' }, { ...hard.options, strongModel: 'strong' });
    expect(models(hard.tools)).toEqual(['strong']);
  });

  it('does not mark a deferred job as finished', async () => {
    const { options } = fixture({ test: vi.fn().mockRejectedValue(new Error('503 outage')) });
    expect((await runJob(brief, { ...options, maxTotalWaitMs: 1 })).status).toBe('deferred');
    expect(await options.store.isJobFinished('issue-1')).toBe(false);
  });

  it('names the Reviewer, not the final check, when the Reviewer refuses a fix', async () => {
    const reject = '{"verdict":"reject","reasons":["changes behaviour"]}';
    const { options, tools } = fixture({}, { review: [reject, reject] });
    expect(await runJob(brief, options)).toMatchObject({ status: 'dropped', rejectedBy: 'review', reasons: ['changes behaviour'] });
    expect(tools.publish).not.toHaveBeenCalled();
  });

  it('tells the second try exactly which new findings to remove', async () => {
    const { options } = fixture({
      confirm: vi.fn().mockResolvedValue({
        status: 'not-confirmed', reason: 'new-findings', beforeFindings: [], afterFindings: [],
        newFindings: [{ ruleId: 'sonarjs/no-dead-store', message: 'Unused value', line: 9, column: 1 }],
      }),
    });
    expect(await runJobTry(brief, 1, [], options)).toMatchObject({
      status: 'retry', reasons: ['new-findings: line 9: sonarjs/no-dead-store: Unused value'],
    });
  });

  it('keeps a long test log short enough for a Windows command line', async () => {
    const { options } = fixture({ test: vi.fn().mockResolvedValue({ exitCode: 1, output: `${'x'.repeat(100_000)}the real error` }) });
    const result = await runJobTry(brief, 1, [], options);
    expect(result.reasons.join('').length).toBeLessThan(5_000);
    expect(result.reasons.join('')).toContain('the real error');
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

    expect((await runJobTry(brief, 1, [], options)).status).toBe('retry');
    expect((await runJobTry(brief, 1, [], options)).status).toBe('ready');

    expect(tools.prepare).toHaveBeenCalledTimes(1);
    expect(tools.fix).toHaveBeenCalledTimes(2);
    expect(tools.commit).toHaveBeenCalledTimes(1);
    expect((await options.store.loadCheckpoint('issue-1:try-1'))?.checkpoint).toMatchObject({ phase: 'finished' });
  });

  it('stops before the next tool after a checkpoint and resumes without repeating it', async () => {
    let stopped = false;
    const { options, tools } = fixture({
      prepare: vi.fn().mockImplementation(() => {
        stopped = true;
        return Promise.resolve({ worktree: join(directory, 'work tree'), branch: 'night/javascript-S3923', baseBranch: 'master' });
      }),
    });
    const stoppingOptions = { ...options, shouldStop: () => stopped };

    await expect(runJobTry(brief, 1, [], stoppingOptions)).rejects.toBeInstanceOf(JobStoppedError);
    expect(tools.prepare).toHaveBeenCalledTimes(1);
    expect(tools.fix).not.toHaveBeenCalled();

    stopped = false;
    expect((await runJobTry(brief, 1, [], stoppingOptions)).status).toBe('ready');
    expect(tools.prepare).toHaveBeenCalledTimes(1);
    expect(tools.fix).toHaveBeenCalledTimes(1);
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
    const retryIssue = JSON.parse(prompts[1]!.slice(prompts[1]!.indexOf('\n') + 1));
    expect(retryIssue.previousRejectionReasons).toEqual([expect.stringContaining('test failed')]);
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

  it('puts fixed safety instructions before structured issue data in the Tirion prompt', async () => {
    let prompt = '';
    const { options } = fixture({
      fix: vi.fn().mockImplementation((input: { prompt: string }) => {
        prompt = input.prompt;
        return Promise.resolve({ status: 'success', exitCode: 0, output: '', model: 'model', tokenCounts: undefined, costUsd: undefined, process: undefined });
      }),
    });
    await runJob(brief, options);

    expect(prompt.startsWith(`${FIX_STEP_INSTRUCTIONS}\n`)).toBe(true);
    expect(prompt).not.toContain(brief.brief);
    const issue = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1));
    expect(issue).toMatchObject({
      file: 'src/a.ts',
      line: 3,
      ruleKey: 'javascript:S3923',
      ruleMessage: 'Duplicate branches',
      codeSnippet: 'line one\nline two\noriginal issue\nline four\nline five',
      previousRejectionReasons: [],
    });
  });

  it('reads the before snapshot with git show and passes its contents to confirm', async () => {
    const { options, tools } = fixture();
    await runJob(brief, options);

    expect(tools.showBase).toHaveBeenCalledWith(options.repo, 'src/a.ts');
    expect(tools.confirm).toHaveBeenCalledWith(
      'javascript:S3923',
      `${options.repo.sourceRepo}/src/a.ts`,
      expect.stringContaining('src/a.ts'),
      3,
      'line one\nline two\noriginal issue\nline four\nline five',
    );
  });

  it.each([
    ['usage-limit', 1, 300_000],
    ['connection-lost', 75, 60_000],
  ] as const)('waits and retries Tirion %s on the same try', async (status, exitCode, delayMs) => {
    const success = { status: 'success', exitCode: 0, output: '', model: 'model', tokenCounts: undefined, costUsd: undefined, process: undefined };
    const { options, tools } = fixture({
      fix: vi.fn()
        .mockResolvedValueOnce({ status, exitCode, output: '', model: 'model', tokenCounts: undefined, costUsd: undefined, process: undefined })
        .mockResolvedValueOnce(success),
    });

    const result = await runJobTry(brief, 1, [], options);

    expect(result.status).toBe('ready');
    expect(tools.fix).toHaveBeenCalledTimes(2);
    expect(tools.prepare).toHaveBeenCalledTimes(1);
    expect(options.sleep).toHaveBeenCalledWith(delayMs);
  });

  it('marks a job deferred after the configured total waiting budget', async () => {
    const { options, tools } = fixture({
      test: vi.fn().mockRejectedValue(new Error('503 outage')),
    });
    const result = await runJobTry(brief, 1, [], { ...options, maxTotalWaitMs: 120_000 });

    expect(result).toMatchObject({ status: 'deferred', rejectedBy: 'test' });
    expect(options.sleep).toHaveBeenCalledTimes(1);
    expect(options.sleep).toHaveBeenCalledWith(60_000);
    expect(tools.ready).not.toHaveBeenCalled();
    expect(await options.store.loadCheckpoint('issue-1:try-2')).toBeUndefined();
  });

  it.each([
    {
      name: 'multiple files',
      diff: { files: [{ path: 'src/a.ts', status: 'M', added: 1, deleted: 0, unified: 'a' }, { path: 'src/b.ts', status: 'M', added: 1, deleted: 0, unified: 'b' }], changedLines: 2 },
      reason: 'at most 1 file',
    },
    {
      name: 'too many lines',
      diff: { files: [{ path: 'src/a.ts', status: 'M', added: 30, deleted: 20, unified: 'a' }], changedLines: 50 },
      reason: 'at most 40 changed lines',
    },
    {
      name: 'new file',
      diff: { files: [{ path: 'src/new.ts', status: 'A', added: 1, deleted: 0, unified: 'a' }], changedLines: 1 },
      reason: 'new file is not allowed',
    },
    {
      name: 'deleted file',
      diff: { files: [{ path: 'src/old.ts', status: 'D', added: 0, deleted: 1, unified: 'a' }], changedLines: 1 },
      reason: 'deleted file is not allowed',
    },
    {
      name: 'manifest',
      diff: { files: [{ path: 'package.json', status: 'M', added: 1, deleted: 0, unified: 'a' }], changedLines: 1 },
      reason: 'protected file is not allowed',
    },
    {
      name: 'lock file',
      diff: { files: [{ path: 'package-lock.json', status: 'M', added: 1, deleted: 0, unified: 'a' }], changedLines: 1 },
      reason: 'protected file is not allowed',
    },
    {
      name: 'CI file',
      diff: { files: [{ path: '.github/workflows/ci.yml', status: 'M', added: 1, deleted: 0, unified: 'a' }], changedLines: 1 },
      reason: 'protected file is not allowed',
    },
    {
      name: 'environment file',
      diff: { files: [{ path: '.env', status: 'M', added: 1, deleted: 0, unified: 'a' }], changedLines: 1 },
      reason: 'protected file is not allowed',
    },
    {
      name: 'test file',
      diff: { files: [{ path: 'test/unit/a.js', status: 'M', added: 1, deleted: 0, unified: 'a' }], changedLines: 1 },
      reason: 'tests, docs and built files',
    },
    {
      name: 'SonarQube settings',
      diff: { files: [{ path: '.sonarcloud.properties', status: 'M', added: 1, deleted: 0, unified: 'a' }], changedLines: 1 },
      reason: 'protected file is not allowed',
    },
    {
      name: 'NOSONAR',
      diff: { files: [{ path: 'src/a.ts', status: 'M', added: 1, deleted: 0, unified: '+call(); // NOSONAR' }], changedLines: 1 },
      reason: 'hiding an issue with a comment',
    },
    {
      name: 'ESLint disable',
      diff: { files: [{ path: 'src/a.ts', status: 'M', added: 1, deleted: 0, unified: '+/* eslint-disable */' }], changedLines: 1 },
      reason: 'hiding an issue with a comment',
    },
  ])('rejects only this job for a diff safety violation: $name', async ({ diff, reason }) => {
    const { options, tools, reviewModel } = fixture({ diff: vi.fn().mockResolvedValue(diff) });
    const result = await runJob(brief, options);

    expect(result.status).toBe('dropped');
    expect(result.reasons.join('; ')).toContain(reason);
    expect(reviewModel.calls).toBe(0);
    expect(tools.test).not.toHaveBeenCalled();
    expect(tools.publish).not.toHaveBeenCalled();
    expect((await options.store.loadFinishedJob('issue-1'))?.result).toMatchObject({ status: 'dropped' });
  });

  it('returns a finished workflow result without running any tools twice', async () => {
    const { options, tools } = fixture();
    expect((await runJobTry(brief, 1, [], options)).status).toBe('ready');
    expect((await runJobTry(brief, 1, [], options)).status).toBe('ready');

    expect(tools.prepare).toHaveBeenCalledTimes(1);
    expect(tools.fix).toHaveBeenCalledTimes(1);
    expect(tools.ready).toHaveBeenCalledTimes(1);
  });

  it('hands a nontransient test failure to the second try', async () => {
    const { options, tools } = fixture({
      test: vi.fn()
        .mockRejectedValueOnce(new Error('syntax failure'))
        .mockResolvedValueOnce({ exitCode: 0, output: '' }),
    });
    const result = await runJob(brief, options);

    expect(result.status).toBe('ready');
    expect(tools.prepare).toHaveBeenCalledTimes(2);
    expect(tools.test).toHaveBeenCalledTimes(2);
    expect(await readFile(join(directory, 'night.log'), 'utf8')).toContain('syntax failure');
  });

  it('keeps the PR as a draft when the final model cannot run', async () => {
    const { options, tools } = fixture({}, { final: [new Error('authentication failed')] });
    const result = await runJob(brief, options);

    expect(result).toMatchObject({ status: 'final-check-not-done', rejectedBy: 'final' });
    expect(tools.ready).not.toHaveBeenCalled();
    expect((await options.store.loadFinishedJob('issue-1'))?.result).toMatchObject({ status: 'final-check-not-done' });
  });

  it('reports the real reason when marking the PR ready fails after a passed final check', async () => {
    const { options } = fixture({ ready: vi.fn().mockRejectedValue(new Error('gh failed: unknown flag')) });
    const result = await runJobTry(brief, 1, [], options);
    expect(result).toMatchObject({ status: 'dropped', rejectedBy: 'record', pullRequest: { number: 7 } });
    expect(result.reasons.join('')).toContain('unknown flag');
  });

  it('marks the PR ready after a short GitHub outage without repeating the final check', async () => {
    const { options, finalModel } = fixture({
      ready: vi.fn().mockRejectedValueOnce(new Error('503 outage')).mockResolvedValueOnce(undefined),
    });
    expect(await runJobTry(brief, 1, [], options)).toMatchObject({ status: 'ready', reasons: [] });
    expect(finalModel.calls).toBe(1);
  });

  it('waits for a busy final model and then finishes the same fix', async () => {
    const { options, tools } = fixture({}, { final: [
      new Error('429 ThrottlingException: Too many requests'), '{"verdict":"no-objection","reasons":[]}',
    ] });
    expect((await runJob(brief, options)).status).toBe('ready');
    expect(options.sleep).toHaveBeenCalledWith(5 * 60_000);
    expect(tools.fix).toHaveBeenCalledTimes(1);
  });

  it('treats a long final-provider outage as not done rather than waiting forever', async () => {
    const { options, tools } = fixture({}, { final: Array.from({ length: 10 }, () => new Error('503 provider outage')) });
    const result = await runJob(brief, options);

    expect(result.status).toBe('final-check-not-done');
    expect(tools.ready).not.toHaveBeenCalled();
    expect(vi.mocked(options.sleep!).mock.calls.map(([delayMs]) => delayMs / 60_000)).toEqual([1, 5, 10]);
  });
});
