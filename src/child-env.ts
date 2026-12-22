export type ChildProgram = 'tirion' | 'test' | 'sonar' | 'github' | 'omega';

const BASE_ENVIRONMENT = [
  'PATH',
  'PATHEXT',
  'COMSPEC',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'OS',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMW6432',
  'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_IDENTIFIER',
  'PROCESSOR_LEVEL',
  'PROCESSOR_REVISION',
  'CI',
  'TERM',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'NODE_ENV',
  'GITHUB_ACTIONS',
  'GITHUB_WORKSPACE',
  'GITHUB_REPOSITORY',
  'GITHUB_SHA',
  'GITHUB_REF',
  'RUNNER_OS',
  'RUNNER_TEMP',
  'RUNNER_TOOL_CACHE',
] as const;

const MODEL_ENVIRONMENT = [
  'AWS_BEARER_TOKEN_BEDROCK',
  'AWS_REGION',
  'NVIDIA_API_KEY',
  'CREW_MODEL',
  'TIRION_MODEL',
  'TIRION_STRONG_MODEL',
  'FINAL_MODEL',
] as const;

const PROGRAM_ENVIRONMENT: Readonly<Record<ChildProgram, readonly string[]>> = {
  tirion: [...MODEL_ENVIRONMENT, 'TIRION_SETTINGS_PATH', 'TIRION_HOME'],
  test: [],
  sonar: ['SONAR_HOST_URL', 'SONAR_TOKEN', 'SONAR_PROJECT_KEY', 'SONAR_ORGANIZATION'],
  github: ['GITHUB_TOKEN', 'GH_TOKEN', 'TARGET_FORK'],
  omega: [...MODEL_ENVIRONMENT, 'OMEGA_API_KEY'],
};

export function allowedVariablesFor(program: ChildProgram): readonly string[] {
  return [...BASE_ENVIRONMENT, ...PROGRAM_ENVIRONMENT[program]];
}

/**
 * Construct an environment from an allowlist, not by deleting a few known secrets.
 * Names are matched case-insensitively so Windows spelling cannot bypass isolation.
 */
export function buildChildEnv(
  program: ChildProgram,
  source: Readonly<Record<string, string | undefined>> = process.env,
): NodeJS.ProcessEnv {
  const allowed = new Set(allowedVariablesFor(program).map((name) => name.toUpperCase()));
  const result: NodeJS.ProcessEnv = {};

  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && allowed.has(name.toUpperCase())) {
      result[name] = value;
    }
  }

  return result;
}
