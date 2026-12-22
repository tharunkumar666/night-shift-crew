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

export function excludedScoutPath(path: string): boolean {
  const normalized = path.replaceAll('\\', '/').toLowerCase();
  if (normalized.endsWith('.min.js')) return true;
  const segments = normalized.split('/');
  const directories = new Set(['dist', 'build', 'coverage', 'node_modules', 'docs', 'test', 'tests', 'spec', 'specs', '__tests__']);
  if (segments.slice(0, -1).some((segment) => directories.has(segment))) return true;
  const filename = segments.at(-1) ?? '';
  return /(?:^|[._-])(?:test|spec)(?:[._-]|$)/.test(filename);
}

/** Each fix is its own PR from the base branch, so fixes in one file must be far enough apart to merge. */
const MAX_ISSUES_PER_FILE = 4;
const MIN_LINES_APART = 15;

/** Rewriting a regular expression safely is hard, so these wait until the easier fixes are done. */
const HARD_RULES = new Set(['S8786']);

export function isHardRule(rule: string): boolean {
  return HARD_RULES.has(rule.split(':').at(-1)?.toUpperCase() ?? '');
}

export function selectScoutIssues(issues: readonly SonarIssue[]): ScoutIssue[] {
  const files = new Map<string, number[]>();
  const selected: ScoutIssue[] = [];
  const easyFirst = [...issues].sort((left, right) => Number(isHardRule(left.rule)) - Number(isHardRule(right.rule)));
  for (const issue of easyFirst) {
    const sonarKey = issue.rule.split(':').at(-1)?.toUpperCase() ?? '';
    const component = issue.component;
    const separator = component.indexOf(':');
    const path = separator === -1 ? component : component.slice(separator + 1);
    if (
      excludedScoutPath(path) ||
      SKIPPED_RULES.has(sonarKey) ||
      !supportsSonarRule(issue.rule)
    ) {
      continue;
    }
    const line = sonarNumber(issue);
    const lines = files.get(path) ?? [];
    if (lines.length >= MAX_ISSUES_PER_FILE || lines.some((other) => Math.abs(other - line) < MIN_LINES_APART)) continue;
    files.set(path, [...lines, line]);
    selected.push({
      key: issue.key,
      rule: issue.rule,
      component,
      path,
      line,
      message: typeof issue['message'] === 'string' ? issue['message'] : '',
    });
  }
  return selected;
}

/** The end of the JSON object that starts at `start`, ignoring braces inside strings. */
function objectEnd(text: string, start: number): number | undefined {
  let depth = 0;
  let inString = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (character === '\\') index += 1;
      else if (character === '"') inString = false;
    } else if (character === '"') inString = true;
    else if (character === '{') depth += 1;
    else if (character === '}') {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return undefined;
}

function asVerdict(json: string): ReviewVerdict | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return undefined;
  }
  const { verdict, reasons } = parsed as { verdict?: unknown; reasons?: unknown };
  if (verdict !== 'reject' && verdict !== 'no-objection') return undefined;
  if (!Array.isArray(reasons) || !reasons.every((reason) => typeof reason === 'string')) return undefined;
  return { verdict, reasons };
}

/** Models often write a sentence around the JSON. If they give more than one verdict, any reject wins. */
export function parseReviewVerdict(value: unknown): ReviewVerdict {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const verdicts: ReviewVerdict[] = [];
  for (let start = text.indexOf('{'); start !== -1; start = text.indexOf('{', start + 1)) {
    const end = objectEnd(text, start);
    const verdict = end === undefined ? undefined : asVerdict(text.slice(start, end));
    if (verdict !== undefined) verdicts.push(verdict);
  }
  const verdict = verdicts.find((item) => item.verdict === 'reject') ?? verdicts[0];
  if (verdict === undefined) throw new Error('Agent answer has no valid reject or no-objection verdict.');
  return verdict;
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
      instructions: 'Review the diff and evidence. Reject only for a specific defect you can point to in the diff or the file: changed behaviour, a weakened check, an unrelated edit, or a fix that only hides the issue. Check definitions in the file before claiming anything about them. Do not reject because of code you cannot see. Return only JSON {"verdict":"reject"|"no-objection","reasons":string[]}. You may reject but may not pass code.',
    },
    final: {
      ...base,
      id: 'final',
      name: 'Final check',
      model: `bedrock:${finalModel}`,
      instructions: 'Perform the final independent check. Reject only for a specific defect you can point to in the diff or the file: changed behaviour, a weakened check, an unrelated edit, or a fix that only hides the issue. Check definitions in the file before claiming anything about them. Do not reject because of code you cannot see. Return only JSON {"verdict":"reject"|"no-objection","reasons":string[]}. You may reject but may not pass code.',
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

  async scout(
    sonar: SonarClient,
    projectKey: string,
    isKnown: (issueKey: string) => boolean | Promise<boolean> = () => false,
  ): Promise<ScoutBrief[]> {
    const selected = selectScoutIssues(await sonar.searchIssues({ projectKey }));
    const briefs: ScoutBrief[] = [];
    for (const issue of selected) {
      if (await isKnown(issue.key)) continue;
      // The brief is only a note for the log, so a model failure must not cost us the issue.
      const brief = await this.#run(this.specs.scout, JSON.stringify(issue)).catch(() => issue.message);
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
