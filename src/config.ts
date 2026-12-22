import { resolve } from 'node:path';

export type Environment = Readonly<Record<string, string | undefined>>;

export interface CrewConfig {
  readonly models: {
    readonly crew: string;
    readonly finalReview: string;
    readonly tirion: string;
    readonly tirionStrong: string;
  };
  readonly aws: {
    readonly bearerToken: string | undefined;
    readonly region: string;
  };
  readonly nvidia: {
    readonly apiKey: string | undefined;
  };
  readonly sonar: {
    readonly hostUrl: string;
    readonly token: string | undefined;
    readonly projectKey: string | undefined;
    readonly organization: string | undefined;
  };
  readonly github: {
    readonly token: string | undefined;
    readonly targetFork: string | undefined;
  };
  readonly omega: {
    readonly apiKey: string | undefined;
  };
  readonly runsDirectory: string;
  readonly target: {
    readonly sourceRepo: string | undefined;
    readonly worktreeRoot: string;
    readonly baseBranch: string;
  };
  readonly run: {
    readonly durationMs: number;
    readonly issueRefreshMs: number;
    readonly stateDirectory: string;
    readonly tirionTimeoutSeconds: number;
    readonly providerProfile: string;
  };
  readonly limits: {
    readonly maxTirionRuns: number;
    readonly maxTirionCostUsd: number;
    readonly gateTimeoutMs: number;
    readonly gatePollIntervalMs: number;
  };
}

const DEFAULT_MODEL = 'moonshotai.kimi-k2.5';
const DEFAULT_FINAL_MODEL = 'global.moonshotai.kimi-k3.1';
const DEFAULT_TIRION_MODEL = 'qwen.qwen3-coder-next';
const DEFAULT_TIRION_STRONG_MODEL = 'global.moonshotai.kimi-k3.1';

function text(source: Environment, name: string): string | undefined {
  const value = source[name]?.trim();
  return value === '' ? undefined : value;
}

/** Child programs run in other folders, so every path must be absolute before it is handed to them. */
function path(source: Environment, name: string, fallback: string): string {
  return resolve(text(source, name) ?? fallback);
}

function secret(source: Environment, name: string): string | undefined {
  const value = source[name];
  return value === '' ? undefined : value;
}

function positiveInteger(source: Environment, name: string, fallback: number): number {
  const raw = text(source, name);
  if (raw === undefined) {
    return fallback;
  }

  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`Environment variable ${name} must be a positive integer.`);
  }

  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`Environment variable ${name} is too large.`);
  }
  return value;
}

export function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end -= 1;
  return url.slice(0, end);
}

function hostUrl(source: Environment): string {
  const raw = text(source, 'SONAR_HOST_URL') ?? 'https://sonarqube.us';
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('Environment variable SONAR_HOST_URL must be a valid HTTP(S) URL.');
  }

  if (
    !['http:', 'https:'].includes(parsed.protocol) ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new Error('Environment variable SONAR_HOST_URL must be an HTTP(S) origin without credentials, query, or fragment.');
  }

  return withoutTrailingSlashes(raw);
}

/** Read configuration from an already-loaded environment. This function never opens a .env file. */
export function loadConfig(source: Environment = process.env): CrewConfig {
  return {
    models: {
      crew: text(source, 'CREW_MODEL') ?? DEFAULT_MODEL,
      finalReview: text(source, 'FINAL_MODEL') ?? DEFAULT_FINAL_MODEL,
      tirion: text(source, 'TIRION_MODEL') ?? DEFAULT_TIRION_MODEL,
      tirionStrong: text(source, 'TIRION_STRONG_MODEL') ?? DEFAULT_TIRION_STRONG_MODEL,
    },
    aws: {
      bearerToken: secret(source, 'AWS_BEARER_TOKEN_BEDROCK'),
      region: text(source, 'AWS_REGION') ?? 'ap-southeast-2',
    },
    nvidia: {
      apiKey: secret(source, 'NVIDIA_API_KEY'),
    },
    sonar: {
      hostUrl: hostUrl(source),
      token: secret(source, 'SONAR_TOKEN'),
      projectKey: text(source, 'SONAR_PROJECT_KEY'),
      organization: text(source, 'SONAR_ORGANIZATION'),
    },
    github: {
      token: secret(source, 'GITHUB_TOKEN'),
      targetFork: text(source, 'TARGET_FORK'),
    },
    omega: {
      apiKey: secret(source, 'OMEGA_API_KEY'),
    },
    runsDirectory: path(source, 'RUNS_DIRECTORY', 'runs'),
    target: {
      sourceRepo: text(source, 'TARGET_REPO') === undefined ? undefined : path(source, 'TARGET_REPO', '.'),
      worktreeRoot: path(source, 'WORKTREE_ROOT', '.state/worktrees'),
      baseBranch: text(source, 'TARGET_BASE_BRANCH') ?? 'master',
    },
    run: {
      durationMs: positiveInteger(source, 'RUN_DURATION_MS', 6.5 * 60 * 60_000),
      issueRefreshMs: positiveInteger(source, 'ISSUE_REFRESH_MS', 20 * 60_000),
      stateDirectory: path(source, 'STATE_DIRECTORY', '.state'),
      tirionTimeoutSeconds: positiveInteger(source, 'TIRION_TIMEOUT_SECONDS', 10 * 60),
      providerProfile: text(source, 'TIRION_PROVIDER_PROFILE') ?? 'bedrock',
    },
    limits: {
      maxTirionRuns: positiveInteger(source, 'MAX_TIRION_RUNS', 150),
      maxTirionCostUsd: positiveInteger(source, 'MAX_TIRION_COST_USD', 25),
      gateTimeoutMs: positiveInteger(source, 'GATE_TIMEOUT_MS', 15 * 60_000),
      gatePollIntervalMs: positiveInteger(source, 'GATE_POLL_INTERVAL_MS', 10_000),
    },
  };
}

/** Values that a logger should redact even when they occur inside a longer message. */
export function configuredSecrets(config: CrewConfig): string[] {
  return [
    config.aws.bearerToken,
    config.nvidia.apiKey,
    config.sonar.token,
    config.github.token,
    config.omega.apiKey,
  ].filter((value): value is string => value !== undefined && value.length > 0);
}
