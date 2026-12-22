import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OmegaRuntime, ProviderRegistry } from '@future-agi/omega-core';
import { CrewAgents, type ScoutBrief } from '../src/agents.js';
import { diffEvidence, runJobTry, type JobOptions } from '../src/job.js';
import { RunLogger } from '../src/log.js';
import type { SonarClient } from '../src/sonar.js';
import { Store } from '../src/store.js';
import { createRepoFixture, git, type RepoFixture } from './repo-fixture.js';

// These run real git. Hand-written diffs in job.test.ts once hid that the real list was always empty.
let repo: RepoFixture;
beforeEach(async () => {
  repo = await createRepoFixture();
  await git(repo.sourceRepo, ['switch', '-c', 'night/x']);
});
afterEach(async () => { await rm(repo.directory, { recursive: true, force: true }); });

async function commitAll(): Promise<void> {
  await git(repo.sourceRepo, ['add', '-A']);
  await git(repo.sourceRepo, ['commit', '-m', 'change']);
}

it('reads the real changed files, line counts and text', async () => {
  await writeFile(join(repo.sourceRepo, 'sample.js'), 'module.exports = 2;\n');
  await mkdir(join(repo.sourceRepo, 'a folder'));
  await writeFile(join(repo.sourceRepo, 'a folder', 'new.js'), '1;\n2;\n');
  await commitAll();
  const diff = await diffEvidence(repo.options, repo.sourceRepo);
  expect(diff.changedLines).toBe(4);
  expect(diff.files).toEqual([
    expect.objectContaining({ path: 'a folder/new.js', status: 'A', added: 2, deleted: 0 }),
    expect.objectContaining({ path: 'sample.js', status: 'M', added: 1, deleted: 1 }),
  ]);
  expect(diff.files[1]!.after).toBe('module.exports = 2;\n');
  expect(diff.files[1]!.unified).toContain('-module.exports = 1;\n+module.exports = 2;');
});

it('reports a rename as a delete and an add', async () => {
  await git(repo.sourceRepo, ['mv', 'sample.js', 'renamed.js']);
  await commitAll();
  const diff = await diffEvidence(repo.options, repo.sourceRepo);
  expect(diff.files.map((file) => [file.status, file.path])).toEqual([['A', 'renamed.js'], ['D', 'sample.js']]);
});

it('sends the job back when Tirion changed nothing', async () => {
  const providers = new ProviderRegistry();
  const runtime = new OmegaRuntime({ providers });
  const test = vi.fn();
  const brief: ScoutBrief = {
    key: 'x', rule: 'javascript:S3923', component: 'p:sample.js', path: 'sample.js', line: 1, message: 'm', brief: 'b',
  };
  const options: JobOptions = {
    runtime,
    agents: new CrewAgents(runtime, providers),
    store: new Store(join(repo.directory, 'state')),
    logger: new RunLogger({ filePath: join(repo.directory, 'night.log') }),
    repo: repo.options,
    tirion: {
      resultFile: join(repo.directory, 'result.json'),
      processRecordFile: join(repo.directory, 'process.json'),
      timeoutSeconds: 1,
      providerProfile: 'p',
      model: 'm',
    },
    sonar: {} as SonarClient,
    projectKey: 'p',
    tools: {
      prepare: async () => ({ worktree: repo.sourceRepo, branch: 'night/x', baseBranch: 'master' }),
      fix: async () => ({
        status: 'success', exitCode: 0, output: '', model: 'm', tokenCounts: undefined, costUsd: undefined, process: undefined,
      }),
      commit: async () => ({ commitSha: 'same', createdCommit: false, changedFiles: [] }),
      test,
    },
  };
  expect(await runJobTry(brief, 1, [], options)).toMatchObject({
    status: 'retry', rejectedBy: 'fix', reasons: ['Tirion changed no files'],
  });
  expect(test).not.toHaveBeenCalled();
});
