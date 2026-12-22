import { withoutTrailingSlashes } from './config.js';

export interface SonarIssue {
  readonly key: string;
  readonly rule: string;
  readonly component: string;
  readonly [field: string]: unknown;
}

export interface SonarClientOptions {
  readonly hostUrl: string;
  readonly token?: string;
  readonly fetch?: typeof globalThis.fetch;
}

export interface IssueQuery {
  readonly projectKey: string;
  readonly rules?: readonly string[];
  readonly severities?: readonly string[];
}

export interface CommitGateQuery {
  readonly projectKey: string;
  readonly commit: string;
  readonly pullRequest?: string;
}

export type CommitGateResult =
  | {
      readonly status: 'passed';
      readonly commit: string;
      readonly analysisId: string | undefined;
      readonly conditions: readonly Record<string, unknown>[];
    }
  | {
      readonly status: 'failed';
      readonly commit: string;
      readonly analysisId: string | undefined;
      readonly gateStatus: string;
      readonly conditions: readonly Record<string, unknown>[];
    }
  | {
      readonly status: 'no-answer';
      readonly commit: string;
      readonly analysisId: string | undefined;
      readonly reason: 'not-found' | 'commit-mismatch' | 'analysis-mismatch' | 'not-ready' | 'timeout';
    };

export interface WaitForGateOptions extends CommitGateQuery {
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly sleep?: (delayMs: number) => Promise<void>;
  readonly now?: () => number;
}

interface Analysis {
  readonly key?: unknown;
  readonly revision?: unknown;
}

interface AnalysisPage {
  readonly analyses?: unknown;
  readonly paging?: {
    readonly total?: unknown;
  };
}

interface IssuePage {
  readonly issues?: unknown;
  readonly paging?: {
    readonly total?: unknown;
  };
}

interface PullRequestList {
  readonly pullRequests?: unknown;
}

interface PullRequest {
  readonly key?: unknown;
  readonly commit?: {
    readonly sha?: unknown;
  };
}

interface GateResponse {
  readonly projectStatus?: {
    readonly status?: unknown;
    readonly analysisId?: unknown;
    readonly revision?: unknown;
    readonly conditions?: unknown;
  };
}

export class SonarHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`SonarQube request failed with HTTP status ${status}.`);
    this.name = 'SonarHttpError';
    this.status = status;
  }
}

const REQUEST_TIMEOUT_MS = 30_000;

const defaultSleep = (delayMs: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, delayMs));

function positiveDuration(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a non-negative finite number.`);
  }
  return value;
}

export class SonarClient {
  readonly #hostUrl: string;
  readonly #token: string | undefined;
  readonly #fetch: typeof globalThis.fetch;

  constructor(options: SonarClientOptions) {
    this.#hostUrl = withoutTrailingSlashes(options.hostUrl);
    this.#token = options.token;
    const fetcher = options.fetch ?? globalThis.fetch;
    if (fetcher === undefined) {
      throw new Error('A fetch implementation is required.');
    }
    this.#fetch = fetcher;
  }

  async searchIssues(query: IssueQuery): Promise<SonarIssue[]> {
    const issues: SonarIssue[] = [];
    const pageSize = 500;

    for (let pageNumber = 1; pageNumber <= 20; pageNumber += 1) {
      const page = await this.#request<IssuePage>('/api/issues/search', {
        componentKeys: query.projectKey,
        resolved: 'false',
        ps: String(pageSize),
        p: String(pageNumber),
        ...(query.rules === undefined || query.rules.length === 0 ? {} : { rules: query.rules.join(',') }),
        ...(query.severities === undefined || query.severities.length === 0
          ? {}
          : { severities: query.severities.join(',') }),
      });
      const pageIssues = Array.isArray(page.issues) ? page.issues as SonarIssue[] : [];
      issues.push(...pageIssues);

      const total = typeof page.paging?.total === 'number' ? page.paging.total : undefined;
      if ((total !== undefined && issues.length >= total) || (total === undefined && pageIssues.length < pageSize)) {
        return issues;
      }
      if (pageIssues.length === 0) {
        return issues;
      }
    }

    throw new Error('SonarQube issue search exceeded the 10,000-result paging window.');
  }

  /** Return a gate verdict only after proving that the requested commit is still current. */
  async qualityGateForCommit(query: CommitGateQuery): Promise<CommitGateResult> {
    if (query.pullRequest !== undefined) {
      return await this.#qualityGateForPullRequest(query, query.pullRequest);
    }

    const analysis = await this.#findAnalysis(query);
    if (analysis === undefined) {
      return { status: 'no-answer', commit: query.commit, analysisId: undefined, reason: 'not-found' };
    }

    const analysisId = analysis.key as string;
    const response = await this.#request<GateResponse>('/api/qualitygates/project_status', { analysisId });
    return this.#gateResult(response, query, analysisId);
  }

  async #qualityGateForPullRequest(query: CommitGateQuery, pullRequest: string): Promise<CommitGateResult> {
    const initial = await this.#findPullRequest(query.projectKey, pullRequest);
    if (initial === undefined) {
      return { status: 'no-answer', commit: query.commit, analysisId: undefined, reason: 'not-found' };
    }
    if (initial.commit?.sha !== query.commit) {
      return { status: 'no-answer', commit: query.commit, analysisId: undefined, reason: 'commit-mismatch' };
    }

    const response = await this.#request<GateResponse>('/api/qualitygates/project_status', {
      projectKey: query.projectKey,
      pullRequest,
    });

    const current = await this.#findPullRequest(query.projectKey, pullRequest);
    if (current === undefined) {
      return { status: 'no-answer', commit: query.commit, analysisId: undefined, reason: 'not-found' };
    }
    if (current.commit?.sha !== query.commit) {
      return { status: 'no-answer', commit: query.commit, analysisId: undefined, reason: 'commit-mismatch' };
    }

    return this.#gateResult(response, query);
  }

  #gateResult(response: GateResponse, query: CommitGateQuery, expectedAnalysisId?: string): CommitGateResult {
    const projectStatus = response.projectStatus;
    const analysisId = expectedAnalysisId ?? (typeof projectStatus?.analysisId === 'string'
      ? projectStatus.analysisId
      : undefined);
    if (projectStatus === undefined) {
      return { status: 'no-answer', commit: query.commit, analysisId, reason: 'not-ready' };
    }
    if (projectStatus.revision !== undefined && projectStatus.revision !== query.commit) {
      return { status: 'no-answer', commit: query.commit, analysisId, reason: 'commit-mismatch' };
    }
    if (
      expectedAnalysisId !== undefined &&
      projectStatus.analysisId !== undefined &&
      projectStatus.analysisId !== expectedAnalysisId
    ) {
      return { status: 'no-answer', commit: query.commit, analysisId, reason: 'analysis-mismatch' };
    }

    const conditions = Array.isArray(projectStatus.conditions)
      ? projectStatus.conditions as Record<string, unknown>[]
      : [];
    if (projectStatus.status === 'OK') {
      return { status: 'passed', commit: query.commit, analysisId, conditions };
    }
    if (projectStatus.status === 'ERROR' || projectStatus.status === 'WARN') {
      return {
        status: 'failed',
        commit: query.commit,
        analysisId,
        gateStatus: projectStatus.status,
        conditions,
      };
    }
    return { status: 'no-answer', commit: query.commit, analysisId, reason: 'not-ready' };
  }

  async waitForQualityGate(options: WaitForGateOptions): Promise<CommitGateResult> {
    const timeoutMs = positiveDuration(options.timeoutMs ?? 15 * 60_000, 'timeoutMs');
    const pollIntervalMs = positiveDuration(options.pollIntervalMs ?? 10_000, 'pollIntervalMs');
    if (pollIntervalMs === 0 && timeoutMs > 0) {
      throw new Error('pollIntervalMs must be greater than zero when timeoutMs is positive.');
    }

    const query: CommitGateQuery = {
      projectKey: options.projectKey,
      commit: options.commit,
      ...(options.pullRequest === undefined ? {} : { pullRequest: options.pullRequest }),
    };
    const sleep = options.sleep ?? defaultSleep;
    const now = options.now ?? (() => performance.now());
    const startedAt = now();

    while (true) {
      const result = await this.qualityGateForCommit(query);
      const elapsedMs = now() - startedAt;
      if (elapsedMs >= timeoutMs) {
        return {
          status: 'no-answer',
          commit: options.commit,
          analysisId: result.analysisId,
          reason: 'timeout',
        };
      }
      if (result.status !== 'no-answer') {
        return result;
      }

      const delay = Math.min(pollIntervalMs, timeoutMs - elapsedMs);
      await sleep(delay);
    }
  }

  async #findAnalysis(query: CommitGateQuery): Promise<Analysis | undefined> {
    const pageSize = 100;
    let seen = 0;

    for (let pageNumber = 1; pageNumber <= 100; pageNumber += 1) {
      const page = await this.#request<AnalysisPage>('/api/project_analyses/search', {
        project: query.projectKey,
        ps: String(pageSize),
        p: String(pageNumber),
      });
      const analyses = Array.isArray(page.analyses) ? page.analyses as Analysis[] : [];
      const match = analyses.find((analysis) => analysis.revision === query.commit);
      if (match !== undefined && typeof match.key === 'string' && match.key.length > 0) {
        return match;
      }

      seen += analyses.length;
      const total = typeof page.paging?.total === 'number' ? page.paging.total : undefined;
      if (
        analyses.length === 0 ||
        (total !== undefined && seen >= total) ||
        (total === undefined && analyses.length < pageSize)
      ) {
        return undefined;
      }
    }

    return undefined;
  }

  async #findPullRequest(projectKey: string, pullRequest: string): Promise<PullRequest | undefined> {
    const response = await this.#request<PullRequestList>('/api/project_pull_requests/list', { project: projectKey });
    const pullRequests = Array.isArray(response.pullRequests)
      ? response.pullRequests as PullRequest[]
      : [];
    return pullRequests.find((entry) => entry.key === pullRequest);
  }

  async #request<T>(path: string, parameters: Readonly<Record<string, string>>): Promise<T> {
    const url = new URL(`${this.#hostUrl}${path}`);
    for (const [name, value] of Object.entries(parameters)) {
      url.searchParams.set(name, value);
    }

    const headers: Record<string, string> = { Accept: 'application/json' };
    if (this.#token !== undefined && this.#token.length > 0) {
      headers['Authorization'] = `Bearer ${this.#token}`;
    }
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('SonarQube request timed out after 30 seconds.'));
        controller.abort();
      }, REQUEST_TIMEOUT_MS);
    });
    const request = (async (): Promise<T> => {
      const response = await this.#fetch(url, { headers, signal: controller.signal });
      if (!response.ok) {
        throw new SonarHttpError(response.status);
      }
      return await response.json() as T;
    })();

    try {
      return await Promise.race([request, timeout]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }
}
