// Pull-the-plug test only: limits the real Scout to one real, open SonarQube issue.
// Nothing else is replaced. npm start never loads this unless CREW_DEPENDENCIES_MODULE points here.
const issue = process.env.PLUG_ISSUE?.trim();

export function createCrewDependencies(base) {
  if (!issue) throw new Error('Set PLUG_ISSUE to the key of one open SonarQube issue.');
  const oneIssue = {
    searchIssues: async (query) => (await base.sonar.searchIssues(query)).filter(({ key }) => key === issue),
  };
  return { scout: (_sonar, projectKey, isKnown) => base.agents.scout(oneIssue, projectKey, isKnown) };
}
