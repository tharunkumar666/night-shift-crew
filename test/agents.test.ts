import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OmegaRuntime, ProviderRegistry, type ModelRequest } from '@future-agi/omega-core';
import { scriptedModel } from '@future-agi/omega-core/testing';
import {
  CrewAgents,
  FailoverModel,
  NVIDIA_BASE_URL,
  createAgentSpecs,
  createProviderRegistry,
  parseReviewVerdict,
  recordHandoff,
  selectScoutIssues,
} from '../src/agents.js';
import { RunLogger } from '../src/log.js';
import type { SonarClient, SonarIssue } from '../src/sonar.js';

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'night agents '));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

function issue(key: string, rule: string, component: string, line = 3): SonarIssue {
  return { key, rule, component, line, message: `message for ${key}` };
}

describe('Scout issue selection', () => {
  it('keeps supported rules, spreads fixes out within a file, and skips complexity, TODO, and regex rules', () => {
    const selected = selectScoutIssues([
      issue('one', 'javascript:S3923', 'project:src/a.ts'),
      issue('too-close', 'javascript:S3923', 'project:src/a.ts', 17),
      issue('two', 'javascript:S3923', 'project:src/a.ts', 18),
      issue('three', 'javascript:S3923', 'project:src/a.ts', 40),
      issue('four', 'javascript:S3923', 'project:src/a.ts', 60),
      issue('over-the-limit', 'javascript:S3923', 'project:src/a.ts', 90),
      issue('complexity', 'javascript:S3776', 'project:src/b.ts'),
      issue('todo', 'javascript:S1135', 'project:src/c.ts'),
      issue('regex', 'javascript:S5843', 'project:src/d.ts'),
      issue('unsupported', 'javascript:S999999', 'project:src/e.ts'),
      issue('dist', 'javascript:S3923', 'project:dist/a.js'),
      issue('build', 'javascript:S3923', 'project:build/a.js'),
      issue('coverage', 'javascript:S3923', 'project:coverage/a.js'),
      issue('modules', 'javascript:S3923', 'project:node_modules/a.js'),
      issue('test', 'javascript:S3923', 'project:src/a.test.ts'),
      issue('spec', 'javascript:S3923', 'project:src/a.spec.ts'),
      issue('docs', 'javascript:S3923', 'project:docs/a.ts'),
      issue('minified', 'javascript:S3923', 'project:src/a.min.js'),
      issue('valid', 'typescript:S3923', 'project:src/f.ts', 8),
    ]);

    expect(selected.map((item) => item.key)).toEqual(['one', 'two', 'three', 'four', 'valid']);
    expect(selected[4]).toMatchObject({ path: 'src/f.ts', line: 8, message: 'message for valid' });
  });
});

describe('Scout order', () => {
  it('puts slow regular expressions after easier issues', () => {
    expect(selectScoutIssues([
      issue('regex', 'javascript:S8786', 'project:src/a.ts'),
      issue('easy', 'javascript:S7773', 'project:src/b.ts'),
    ]).map((item) => item.key)).toEqual(['easy', 'regex']);
  });
});

describe('review verdicts', () => {
  const reject = '{"verdict":"reject","reasons":["wrong } branch"]}';
  const pass = '{"verdict":"no-objection","reasons":[]}';

  it.each([
    ['plain JSON', reject],
    ['a Markdown fence', `\`\`\`json\n${reject}\n\`\`\``],
    ['a sentence before it', `Looking at \`if (a) { b(); }\`, this is wrong.\n${reject}`],
    ['a sentence after it', `${reject}\n\nThe branch changed.`],
    ['a conflicting pass', `${pass}\n${reject}`],
  ])('reads a reject from %s', (_name, text) => {
    expect(parseReviewVerdict(text)).toEqual({ verdict: 'reject', reasons: ['wrong } branch'] });
  });

  it.each(['Looks good to me', '{"verdict":"approved","reasons":[]}', '{"verdict":"no-objection"}', '{"verdict":"no-obj'])(
    'refuses an answer without a clear verdict: %s',
    (text) => { expect(() => parseReviewVerdict(text)).toThrow(/no valid/); },
  );
});

describe('Omega crew agents', () => {
  it('briefs only new issues and keeps an issue whose brief fails', async () => {
    const model = scriptedModel({ id: 'bedrock:moonshotai.kimi-k2.5', turns: [new Error('model refused')] });
    const providers = new ProviderRegistry().register(model);
    const agents = new CrewAgents(new OmegaRuntime({ providers }), providers);
    const sonar = {
      searchIssues: async () => [
        issue('done', 'javascript:S3923', 'project:src/a.ts'),
        issue('new', 'javascript:S3923', 'project:src/b.ts'),
      ],
    } as unknown as SonarClient;
    expect(await agents.scout(sonar, 'project', (key) => key === 'done')).toEqual([
      expect.objectContaining({ key: 'new', brief: 'message for new' }),
    ]);
    expect(model.calls).toBe(1);
  });

  it('writes Scout briefs and returns Reviewer, final, and Reporter outputs with scripted models', async () => {
    const model = scriptedModel({
      id: 'bedrock:moonshotai.kimi-k2.5',
      turns: [
        'Fix the duplicated branch only.',
        '{"verdict":"no-objection","reasons":[]}',
        'Morning report: one verified fix.',
      ],
    });
    const finalModel = scriptedModel({
      id: 'bedrock:global.moonshotai.kimi-k3.1',
      turns: ['{"verdict":"reject","reasons":["needs a smaller diff"]}'],
    });
    const providers = new ProviderRegistry().register(model).register(finalModel);
    const runtime = new OmegaRuntime({ providers });
    const agents = new CrewAgents(runtime, providers);
    const sonar = {
      searchIssues: async () => [issue('one', 'javascript:S3923', 'project:src/a.ts')],
    } as unknown as SonarClient;

    expect(await agents.scout(sonar, 'project')).toEqual([
      expect.objectContaining({ key: 'one', brief: 'Fix the duplicated branch only.' }),
    ]);
    expect(await agents.review('diff')).toEqual({ verdict: 'no-objection', reasons: [] });
    expect(await agents.finalCheck('diff')).toEqual({ verdict: 'reject', reasons: ['needs a smaller diff'] });
    expect(await agents.report('evidence')).toBe('Morning report: one verified fix.');
    expect(model.calls).toBe(3);
    expect(finalModel.calls).toBe(1);
    expect(agents.specs.reviewer.tools).toEqual([]);
    expect(agents.specs.final.model).toBe('bedrock:global.moonshotai.kimi-k3.1');
  });

  it('falls back to the backup provider for a retryable limit without calling a live service', async () => {
    const primary = scriptedModel({
      id: 'bedrock:primary',
      turns: [Object.assign(new Error('usage limit'), { status: 429 })],
    });
    const backup = scriptedModel({ id: 'nvidia:backup', turns: ['{"verdict":"no-objection","reasons":[]}'] });
    const model = new FailoverModel('bedrock:primary', [primary, backup]);

    const response = await model.generate({ messages: [] } as unknown as ModelRequest);

    expect(response.content).toBe('{"verdict":"no-objection","reasons":[]}');
    expect(primary.calls).toBe(1);
    expect(backup.calls).toBe(1);
  });

  it('does not fall back for a sign-in failure', async () => {
    const failure = new Error('authentication failed');
    const primary = scriptedModel({ id: 'bedrock:primary', turns: [failure] });
    const backup = scriptedModel({ id: 'nvidia:backup', turns: ['unexpected'] });
    const model = new FailoverModel('bedrock:primary', [primary, backup]);

    await expect(model.generate({ messages: [] } as unknown as ModelRequest)).rejects.toBe(failure);
    expect(backup.calls).toBe(0);
  });

  it('requires a failover provider and accepts object-form verdicts', () => {
    expect(() => new FailoverModel('empty', [])).toThrow(/At least one model provider/);
    expect(parseReviewVerdict({ verdict: 'reject', reasons: ['unsafe'] })).toEqual({
      verdict: 'reject', reasons: ['unsafe'],
    });
  });

  it('declares the Bedrock models and NVIDIA backup endpoint without making requests', () => {
    expect(NVIDIA_BASE_URL).toBe('https://integrate.api.nvidia.com/v1');
    expect(() => createProviderRegistry({ AWS_BEARER_TOKEN_BEDROCK: 'test-secret', AWS_REGION: 'test-region' })).not.toThrow();
    expect(createAgentSpecs().reviewer.model).toBe('bedrock:moonshotai.kimi-k2.5');
    expect(createAgentSpecs('custom-crew', 'custom-final').final.model).toBe('bedrock:custom-final');
    expect(createProviderRegistry({ CREW_MODEL: 'custom-crew', FINAL_MODEL: 'custom-final' }).has('bedrock:custom-crew')).toBe(true);
  });

  it('validates verdict shape instead of accepting arbitrary model text', () => {
    expect(() => parseReviewVerdict('{"verdict":"pass","reasons":[]}')).toThrow(/no valid reject or no-objection verdict/);
    expect(() => parseReviewVerdict('{"verdict":"reject","reasons":"bad"}')).toThrow(/no valid reject or no-objection verdict/);
  });
});

describe('handoffs', () => {
  it('records sender, receiver, reason, and time in the run log', async () => {
    const logger = new RunLogger({ filePath: join(directory, 'night.log') });
    const record = recordHandoff(logger, 'Reviewer', 'Fixer', 'tests failed', () => new Date('2026-01-01T00:00:00.000Z'));

    expect(record).toEqual({
      from: 'Reviewer', to: 'Fixer', reason: 'tests failed', time: '2026-01-01T00:00:00.000Z',
    });
    const log = await readFile(join(directory, 'night.log'), 'utf8');
    expect(log).toContain('Reviewer');
    expect(log).toContain('Fixer');
    expect(log).toContain('tests failed');
  });
});
