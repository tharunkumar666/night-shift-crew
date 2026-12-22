import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OmegaRuntime, ProviderRegistry } from '@future-agi/omega-core';
import { scriptedModel } from '@future-agi/omega-core/testing';
import { CrewAgents, CREW_MODEL, FINAL_MODEL } from '../../dist/agents.js';

export async function createCrewDependencies() {
  const directory = process.env.CREW_TEST_DIRECTORY;
  if (!directory) throw new Error('CREW_TEST_DIRECTORY is required.');
  const events = join(directory, 'events.jsonl');
  const fixStarted = join(directory, 'fix-started.marker');
  const record = (step) => appendFileSync(events, `${JSON.stringify({ step })}\n`);
  const providers = new ProviderRegistry()
    .register(scriptedModel({ id: `bedrock:${CREW_MODEL}`, turns: ['{"verdict":"no-objection","reasons":[]}'] }))
    .register(scriptedModel({ id: `bedrock:${FINAL_MODEL}`, turns: ['{"verdict":"no-objection","reasons":[]}'] }));
  const runtime = new OmegaRuntime({ providers });
  const agents = new CrewAgents(runtime, providers);
  const brief = {
    key: 'issue-1', rule: 'javascript:S3923', component: 'project:src/a.ts',
    path: 'src/a.ts', line: 3, message: 'Duplicate branches', brief: 'Fix one issue.',
  };
  const pullRequest = { number: 7, url: 'https://example.test/pr/7', isDraft: false };
  const tools = {
    prepare: async () => {
      record('prepare');
      return { worktree: join(directory, 'work tree'), branch: 'night/issue-1', baseBranch: 'master' };
    },
    fix: async () => {
      record('fix');
      if (!existsSync(fixStarted)) {
        writeFileSync(fixStarted, 'fix is running');
        await new Promise(() => undefined);
      }
      return { status: 'success', exitCode: 0, output: '', model: 'model', tokenCounts: undefined, costUsd: undefined, process: undefined };
    },
    commit: async () => {
      record('commit');
      return { commitSha: 'sha-one', createdCommit: true, changedFiles: ['src/a.ts'] };
    },
    diff: async () => ({
      files: [{ path: 'src/a.ts', status: 'M', added: 1, deleted: 1, unified: 'diff' }],
      changedLines: 2,
    }),
    showBase: async () => 'one\ntwo\noriginal\nfour\nfive',
    test: async () => {
      record('test');
      return { exitCode: 0, output: '' };
    },
    confirm: async () => {
      record('confirm');
      return { status: 'confirmed', reason: undefined, beforeFindings: [], afterFindings: [], newFindings: [] };
    },
    publish: async () => {
      record('publish');
      return { commitSha: 'sha-one', createdCommit: false, changedFiles: ['src/a.ts'], pullRequest };
    },
    gate: async () => {
      record('gate');
      return { status: 'passed', commit: 'sha-one', analysisId: 'analysis', conditions: [] };
    },
    ready: async () => { record('record'); },
  };
  return {
    agents,
    sonar: {},
    tools,
    scout: async () => {
      if (process.env.CREW_TEST_STOP_AFTER_READY === '1') {
        process.emit('SIGTERM');
        return [];
      }
      return [brief];
    },
  };
}
