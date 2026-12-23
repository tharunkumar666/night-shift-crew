# Night Shift Crew

A small team of AI agents that fixes SonarQube issues overnight and leaves you pull requests to review in the morning.

Every code change is made by [Tirion](https://github.com/tirioncode/tirion), Sonar's coding agent. The crew around it runs on [Omega](https://docs.futureagi.com/docs/omega). A pull request is marked ready only when the tests pass, the original issue is gone, and the SonarQube quality gate passes on that exact commit. Nothing is ever merged automatically.

Built for the WeMakeDevs Night Shift hackathon, December 2026.

## Results from the real run

The crew worked on [our fork of Showdown](https://github.com/tharunkumar666/showdown/pulls) on the night of December 22 to 23, 2026. The logs and reports in [`runs/`](runs) are unedited.

| | First stretch | Overnight run |
|---|---|---|
| Time (IST) | 10:46 PM to 11:16 PM | 11:16 PM to 5:46 AM |
| Hours unattended | 0.5 | **6.5** |
| Jobs marked ready | 8 | 12 |
| Fixes dropped | 3 | 10 |
| Tirion runs | 19 | 34 |
| Tirion's cost estimate | $2.04 | $8.91 |
| Log | [2026-12-22T22-46-58-445](runs/2026-12-22T22-46-58-445) | [2026-12-22T23-16-43-590](runs/2026-12-22T23-16-43-590) |

What to know when reading these numbers:

- **Much of the night was quiet.** The overnight run spent 5.37 of its 6.5 hours waiting. It ran out of issues it could check at 1:09 AM, then looked for new ones every 20 minutes until its deadline. About 45 minutes of the waiting was for the final model's usage limit.
- **We stopped the first stretch ourselves** to raise a run limit that would have ended the night early, and to make the final check wait for a busy model. Two jobs from it were finished in the overnight run.
- **About four in ten fixes were dropped.** Most needed a slow regular expression rewritten safely, and the checks refused the result. The reasons are in each report.
- The cost leaves out the Scout, Reviewer and final check calls, which the crew does not track.

### Pulling the plug

On December 23 we killed the real crew while Tirion was in the middle of a fix, then ran `npm start` again. It continued from its last saved step without repeating the finished `prepare` step, and the job ended as ready in [Showdown pull request 22](https://github.com/tharunkumar666/showdown/pull/22). The log is in [`runs/pull-the-plug/`](runs/pull-the-plug).

This was a separate short test, not part of the overnight run. We chose the issue for it: an easy one the crew had not tried. Tirion, SonarQube, GitHub and the models were all real.

## The crew

| Agent | Job |
|---|---|
| Scout | Reads open SonarQube issues, picks ones we can check locally, writes a short brief |
| Fixer | Hands one issue to Tirion on its own branch |
| Verifier | Runs the tests, checks the issue is gone, opens a draft PR, waits for the quality gate |
| Reviewer | Reads the real diff and can reject it. A stronger model repeats this as the final check |
| Reporter | Writes `report.md` from the saved results |

Scout, Reviewer and the final check use AI models through Omega. Fixer runs Tirion. Verifier and Reporter are plain code, so a model can reject a change but can never pass one on its own.

## One job

`prepare → fix → test → confirm → review → publish → gate → final → record`

- Each step is saved to disk. After a crash or power cut, the crew continues from the last saved step.
- A rejected fix gets one more try, with the reasons. Then it is dropped and listed in the report.
- `confirm` runs the same rule SonarQube uses, before and after the change. The rules come from `eslint-plugin-sonarjs` and `eslint-plugin-unicorn`.
- Easy issues go first. A cheaper model makes the first try, and a stronger one handles hard rules and second tries.

## Safety limits

- One file and at most 40 changed lines per fix. No new, deleted or renamed files.
- Changes to tests, docs, built files, packages, CI or SonarQube settings are refused.
- Hiding an issue with `NOSONAR`, `eslint-disable` or `@ts-ignore` is refused.
- The night stops at 150 Tirion runs or an estimated $25 of Tirion use, whichever comes first. Change these with `MAX_TIRION_RUNS` and `MAX_TIRION_COST_USD`.
- PRs go only to your own fork.
- Tirion and the target's tests never receive the SonarQube or GitHub tokens. Logs remove secrets.

## Run it

You need Node.js 22.18 or later, Git, the [GitHub CLI](https://cli.github.com) (signed in), Tirion, and a fork that SonarQube Cloud already analyses. Preflight's power and restart checks need Windows.

1. Install the packages: `npm ci`
2. Copy `.env.example` to `.env` and fill in at least:

   | Setting | What it is |
   |---|---|
   | `AWS_BEARER_TOKEN_BEDROCK`, `AWS_REGION` | Amazon Bedrock access for the models |
   | `NVIDIA_API_KEY` | Backup model for Scout and Reviewer |
   | `SONAR_HOST_URL`, `SONAR_TOKEN`, `SONAR_PROJECT_KEY` | The SonarQube project of the fork |
   | `TARGET_FORK` | The fork, as `owner/repo` |
   | `TARGET_REPO`, `TARGET_BASE_BRANCH` | Its local folder and main branch |

3. Give Tirion a settings file with a Bedrock profile, and point `TIRION_SETTINGS_PATH` at it. The default is `../tirion-config/settings.toml`.
4. Check everything is ready: `npm run preflight`
5. Start the night: `npm start`

It works for 6.5 hours, looking for new issues every 20 minutes. The log and report are in `runs/<start time>/`. To resume after a crash, run `npm start` again.

## Try the demo

After `npm ci --ignore-scripts`, run `npm run demo` with Node.js 22 and Git. It needs no accounts, keys, or network. A new folder in `demo-runs/` shows the real crew being killed mid-fix and resumed with stand-ins for Tirion, SonarQube, GitHub, and the models; this is not the real overnight run.

## Tests

`npm run typecheck` and `npm run test:coverage`. One test kills the crew during a fix, restarts it, and checks that no finished step ran twice. GitHub Actions runs both, then a SonarQube scan.

## Tools used to build this

- **Tirion** is the main tool. It wrote the crew's code from the prompts in [docs/PLAN.md](docs/PLAN.md).
- **Claude Code** planned the work, wrote those prompts and reviewed the result. It also wrote some fixes directly, including the diff reading, path handling, safety limits and this README. Those commits are marked `Co-Authored-By: Claude`.

## License

[MIT](LICENSE)
