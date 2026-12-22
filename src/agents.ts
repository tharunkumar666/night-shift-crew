import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  agentStep,
  chatCompletionsModel,
  createBedrockProvider,
  defineWorkflow,
  inputStep,
  isRetryableModelError,
  outputStep,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from '@future-agi/omega-core';
import { supportsSonarRule } from './confirm.js';
import type { Environment } from './config.js';
import { RunLogger } from './log.js';
import type { SonarClient, SonarIssue } from './sonar.js';

export const CREW_MODEL = 'moonshotai.kimi-k2.5';
export const FINAL_MODEL = 'global.moonshotai.kimi-k3.1';
export const NVIDIA_BACKUP_MODEL = 'nvidia/nemotron-3.5-lightning-30b-a3b';
export const NVIDIA_BASE_URL = 'https://integrate.api.nvidia.com/v1';

export interface ScoutIssue {
  readonly key: string;
  readonly rule: string;
  readonly component: string;
  readonly path: string;
  readonly line: number;
  readonly message: string;
}

export interface ScoutBrief extends ScoutIssue {
  readonly brief: string;
}

export interface ReviewVerdict {
  readonly verdict: 'reject' | 'no-objection';
  readonly reasons: readonly string[];
}

export interface HandoffRecord {
  readonly from: string;
  readonly to: string;
  readonly reason: string;
  readonly time: string;
}

const SKIPPED_RULES = new Set([
  'S3776', 'S1135', 'S5843', 'S5852', 'S5867', 'S6019', 'S2639', 'S4784', 'S4787',
]);

function sonarNumber(issue: SonarIssue): number {
  const textRange = issue['textRange'] as { startLine?: unknown } | undefined;
  const line = typeof issue['line'] === 'number' ? issue['line'] : textRange?.startLine;
  return typeof line === 'number' && Number.isInteger(line) && line > 0 ? line : 1;
}

function excludedScoutPath(path: string): boolean {
  const normalized = path.replaceAll('\\', '/').toLowerCase();
  if (normalized.endsWith('.min.js')) return true;
  const segments = normalized.split('/');
  const directories = new Set(['dist', 'build', 'coverage', 'node_modules', 'docs', 'test', 'tests', 'spec', 'specs', '__tests__']);
  if (segments.slice(0, -1).some((segment) => directories.has(segment))) return true;
  const filename = segments.at(-1) ?? '';
  return /(?:^|[._-])(?:test|spec)(?:[._-]|$)/.test(filename);
}

export function selectScoutIssues(issues: readonly SonarIssue[]): ScoutIssue[] {
  const files = new Set<string>();
  const selected: ScoutIssue[] = [];
  for (const issue of issues) {
    const sonarKey = issue.rule.split(':').at(-1)?.toUpperCase() ?? '';
    const component = issue.component;
    const separator = component.indexOf(':');
    const path = separator === -1 ? component : component.slice(separator + 1);
    if (
      files.has(path) ||
      excludedScoutPath(path) ||
      SKIPPED_RULES.has(sonarKey) ||
      !supportsSonarRule(issue.rule)
    ) {
      continue;
    }
    files.add(path);
    selected.push({
      key: issue.key,
      rule: issue.rule,
      component,
      path,
      line: sonarNumber(issue),
      message: typeof issue['message'] === 'string' ? issue['message'] : '',
    });
  }
  return selected;
}

export function parseReviewVerdict(value: unknown): ReviewVerdict {
  const text = typeof value === 'string'
    ? value
    : JSON.stringify(value);
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null) throw new Error('Agent verdict is not an object.');
  const verdict = (parsed as { verdict?: unknown }).verdict;
  const reasons = (parsed as { reasons?: unknown }).reasons;
  if (verdict !== 'reject' && verdict !== 'no-objection') {
    throw new Error('Agent verdict must be reject or no-objection.');
  }
  if (!Array.isArray(reasons) || !reasons.every((reason) => typeof reason === 'string')) {
    throw new Error('Agent verdict reasons must be strings.');
  }
  return { verdict, reasons };
}

/** Tries each configured provider in order. A provider is tried only for a retryable limit/outage. */
export class FailoverModel implements ModelProvider {
  readonly supports = ['text'] as const;
  readonly id: string;
  readonly #providers: readonly ModelProvider[];
  readonly #logger: RunLogger | undefined;

  constructor(id: string, providers: readonly ModelProvider[], logger?: RunLogger) {
    if (providers.length === 0) throw new Error('At least one model provider is required.');
    this.id = id;
    this.#providers = providers;
    this.#logger = logger;
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    let lastError: unknown;
    for (const [index, provider] of this.#providers.entries()) {
      try {
        return await provider.generate(request);
      } catch (error) {
        lastError = error;
        if (!isRetryableModelError(error) || index + 1 === this.#providers.length) throw error;
        this.#logger?.warn('model provider failed; switching to backup', {
          from: provider.id,
          to: this.#providers[index + 1]?.id,
        });
      }
    }
    throw lastError;
  }
}

export function createProviderRegistry(environment: Environment, logger?: RunLogger): ProviderRegistry {
  const crewModel = environment['CREW_MODEL']?.trim() || CREW_MODEL;
  const finalModel = environment['FINAL_MODEL']?.trim() || FINAL_MODEL;
  const crewBedrock = createBedrockProvider({
    model: crewModel,
    id: `bedrock:${crewModel}`,
    env: environment,
  });
  const crewBackup = chatCompletionsModel({
    id: `nvidia:${NVIDIA_BACKUP_MODEL}`,
    model: NVIDIA_BACKUP_MODEL,
    baseUrl: NVIDIA_BASE_URL,
    ...(environment['NVIDIA_API_KEY'] === undefined ? {} : { apiKey: environment['NVIDIA_API_KEY'] }),
  });
  const finalBedrock = createBedrockProvider({
    model: finalModel,
    id: `bedrock:${finalModel}`,
    env: environment,
  });
  return new ProviderRegistry()
    .register(new FailoverModel(`bedrock:${crewModel}`, [crewBedrock, crewBackup], logger))
    .register(new FailoverModel(`bedrock:${finalModel}`, [finalBedrock], logger));
}

export function createAgentSpecs(crewModel = CREW_MODEL, finalModel = FINAL_MODEL): Record<'scout' | 'reviewer' | 'final' | 'reporter', AgentSpec> {
  const base = {
    model: `bedrock:${crewModel}`,
    tools: [] as string[],
  };
  return {
    scout: {
      ...base,
      id: 'scout',
      name: 'Scout',
      instructions: 'Write a short, factual fix brief for one SonarQube issue. Include the rule, file, line and smallest safe fix.',
    },
    reviewer: {
      ...base,
      id: 'reviewer',
      name: 'Reviewer',
      instructions: 'Review the diff and evidence. Return only JSON {"verdict":"reject"|"no-objection","reasons":string[]}. You may reject but may not pass code.',
    },
    final: {
      ...base,
      id: 'final',
      name: 'Final check',
      model: `bedrock:${finalModel}`,
      instructions: 'Perform the final independent check. Return only JSON {"verdict":"reject"|"no-objection","reasons":string[]}. You may reject but may not pass code.',
    },
    reporter: {
      ...base,
      id: 'reporter',
      name: 'Reporter',
      instructions: 'Write a concise, honest morning report from the supplied evidence. Never claim unverified fixes.',
    },
  };
}

function outputText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (typeof output === 'object' && output !== null) {
    const content = (output as { content?: unknown }).content;
    if (typeof content === 'string') return content;
  }
  throw new Error('Omega agent returned no text.');
}

export class CrewAgents {
  readonly runtime: OmegaRuntime;
  readonly providers: ProviderRegistry;
  readonly specs: ReturnType<typeof createAgentSpecs>;
  readonly #runner: AgentWorkflowRunner;

  constructor(runtime: OmegaRuntime, providers: ProviderRegistry, models?: { crew: string; finalReview: string }) {
    this.runtime = runtime;
    this.providers = providers;
    this.specs = createAgentSpecs(models?.crew, models?.finalReview);
    this.#runner = new AgentWorkflowRunner({ runtime, agents: Object.values(this.specs) });
  }

  async #run(spec: AgentSpec, prompt: string): Promise<string> {
    const workflow = defineWorkflow({
      id: `agent-${spec.id}`,
      name: spec.name,
      steps: [
        inputStep(),
        agentStep('agent', spec, { input: '{{input.prompt}}' }),
        outputStep('final', { inputFrom: 'nodes.agent.content' }),
      ],
    }).workflow;
    const run = await this.#runner.run(workflow, { input: { prompt } });
    if (run.status !== 'succeeded') throw new Error(`Omega agent ${spec.id} failed: ${JSON.stringify(run.output)}`);
    return outputText(run.output);
  }

  async scout(sonar: SonarClient, projectKey: string): Promise<ScoutBrief[]> {
    const selected = selectScoutIssues(await sonar.searchIssues({ projectKey }));
    const briefs: ScoutBrief[] = [];
    for (const issue of selected) {
      const brief = await this.#run(this.specs.scout, JSON.stringify(issue));
      briefs.push({ ...issue, brief });
    }
    return briefs;
  }

  async review(prompt: string): Promise<ReviewVerdict> {
    return parseReviewVerdict(await this.#run(this.specs.reviewer, prompt));
  }

  async finalCheck(prompt: string): Promise<ReviewVerdict> {
    return parseReviewVerdict(await this.#run(this.specs.final, prompt));
  }

  async report(evidence: string): Promise<string> {
    return await this.#run(this.specs.reporter, evidence);
  }
}

export function recordHandoff(
  logger: RunLogger,
  from: string,
  to: string,
  reason: string,
  now: () => Date = () => new Date(),
): HandoffRecord {
  const record = { from, to, reason, time: now().toISOString() };
  logger.info('handoff', record);
  return record;
}
