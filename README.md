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
- **One manual step between the two.** Before starting the overnight run, we set aside two saved files from the first stretch: its night record, so a new night would start, and one job's result, so its unfinished final check could be tried again ([Showdown pull request 9](https://github.com/tharunkumar666/showdown/pull/9)). This was done before the 6.5 hours began. No log was changed.
- **About four in ten fixes were dropped.** Most needed a slow regular expression rewritten safely, and the checks refused the result. The reasons are in each report.
- The cost leaves out the Scout, Reviewer and final check calls, which the crew does not track.

### Pulling the plug

On December 23 we killed the real crew while Tirion was in the middle of a fix, then ran `npm start` again. It continued from its last saved step without repeating the finished `prepare` step, and the job ended as ready in [Showdown pull request 22](https://github.com/tharunkumar666/showdown/pull/22). The log is in [`runs/pull-the-plug/`](runs/pull-the-plug).

This was a separate short test, not part of the overnight run. We chose the issue for it: an easy one the crew had not tried. A small script limited Scout to that one open issue, and another killed the crew process while Tirion was working. Both are in [`scripts/pull-the-plug/`](scripts/pull-the-plug); since the test we only moved them there and made the issue key a setting. The fix, the kill and the recovery were real, and so were Tirion, SonarQube, GitHub and the models.

You can [run this test yourself](#pull-the-plug-yourself).

## How it works

```mermaid
flowchart TD
    S[("SonarQube Cloud<br/>open issues")] --> A["Scout<br/>picks one issue we can check locally"]
    A --> B["Fixer<br/>Tirion changes the code on its own branch"]
    B --> C{"Verifier<br/>tests pass and issue gone?"}
    C -->|yes| D{"Reviewer<br/>is the diff safe?"}
    D -->|yes| E["Verifier<br/>opens a draft pull request"]
    E --> F{"SonarQube quality gate<br/>passes on this exact commit?"}
    F -->|yes| G{"Final check<br/>by a stronger model"}
    G -->|no objection| H["Pull request marked ready<br/>a person decides whether to merge"]
    C -->|no| R{"First try?"}
    D -->|no| R
    F -->|no| R
    G -->|rejected| R
    R -->|"yes, send the reasons back"| B
    R -->|no| X["Dropped, with the reasons"]
    H --> P["Reporter<br/>writes report.md"]
    X --> P
```

In short: Scout finds the work, Tirion does it, and four separate checks have to agree before a person is asked to look.

**What happens after a crash.** Each try is one Omega workflow, and every finished step is saved in `.state/`. When you run `npm start` again, the crew finds the unfinished job, skips the steps already saved, and carries on from the one that was interrupted.

```mermaid
flowchart LR
    K["Crew is killed<br/>during fix"] --> N["npm start"]
    N --> L["Load the last<br/>saved step"]
    L --> M["prepare: already done,<br/>skipped"]
    M --> O["fix: started again"]
    O --> Q["test, confirm, review<br/>and the rest"]
```

This follows Omega's cookbook recipe 39, [crash-safe workflow](https://github.com/future-agi/omega/tree/main/examples/cookbook/39-crash-safe-workflow). The agents and workflow run on `@future-agi/omega-core`.

**What happens when something is down.** Lost connections and usage limits are waited out and retried automatically. A killed process can't restart itself, so that needs `npm start`.

**Where the code is**

| Part | File |
|---|---|
| Start, resume and the main loop | [`src/main.ts`](src/main.ts) |
| Scout, Reviewer and the final check | [`src/agents.ts`](src/agents.ts) |
| The nine steps of one job | [`src/job.ts`](src/job.ts) |
| Running Tirion | [`src/tirion.ts`](src/tirion.ts) |
| Issues and the quality gate | [`src/sonar.ts`](src/sonar.ts) |
| SonarQube's rule, run locally | [`src/confirm.ts`](src/confirm.ts) |
| Branches and pull requests | [`src/repo.ts`](src/repo.ts) |
| Saved steps and finished jobs | [`src/store.ts`](src/store.ts) |
| Waiting and retrying | [`src/waiting.ts`](src/waiting.ts) |
| The morning report | [`src/report.ts`](src/report.ts) |

## The crew

| Agent | Job |
|---|---|
| Scout | Reads open SonarQube issues, picks ones we can check locally, and writes a short note about each in the log |
| Fixer | Gives Tirion one issue on its own branch: the rule, SonarQube's message, the code around it, and the reasons if an earlier try was rejected |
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

   **Bedrock keys expire.** The key we used was created on December 22, 2026 and lasts about 7 days, so it stops working around December 29. No key is included in this repo, so use your own. If the crew worked before and Bedrock starts refusing the key, create a new one and update `.env`. The [demo](#try-the-demo) needs no key and is not affected.

3. Give Tirion a settings file with a Bedrock profile. [`tirion-settings.example.toml`](tirion-settings.example.toml) is a sample: set your region in it and put `TIRION_SETTINGS_PATH=tirion-settings.example.toml` in `.env`. Without that setting, the crew looks for `../tirion-config/settings.toml`.
4. Check everything is ready: `npm run preflight`. It expects at least 32 usable issues, enough for a full night. For a smaller project, set `MIN_USABLE_ISSUES` in `.env`. This only changes the check, not the crew.
5. Start the night: `npm start`

It works for 6.5 hours, looking for new issues every 20 minutes. The log and report are in `runs/<start time>/`. To resume after a crash, run `npm start` again.

## Pull the plug yourself

This uses the real services, so finish the setup above first. For a version with no keys, see [the demo](#try-the-demo).

1. Pick an open issue in your fork's SonarQube project that the crew has not tried. An easy rule such as S7773 is quickest. Its key is the `open=` part of the issue's web address.
2. In a new PowerShell window in this folder, start the crew on that one issue. It gets its own state folder, so it can't mix with a normal run:

   ```powershell
   $env:STATE_DIRECTORY = '.state/pull-the-plug'
   $env:RUNS_DIRECTORY = 'runs/pull-the-plug'
   $env:CREW_DEPENDENCIES_MODULE = 'scripts/pull-the-plug/one-issue.mjs'
   $env:RUN_DURATION_MS = '1200000'
   $env:PLUG_ISSUE = '<the issue key>'
   npm start
   ```

3. Straight away, in a second window: `node scripts/pull-the-plug/kill-crew.mjs`. It waits until Tirion is fixing the issue, then kills the crew.
4. In the first window, run `npm start` again. The log shows the job resuming, without a second `prepare`.
5. When the job is finished, press Ctrl+C to write the report, and close that window so its settings don't affect a normal run.

## Try the demo

After `npm ci --ignore-scripts`, run `npm run demo` with Node.js 22 and Git. It needs no accounts, keys, or network. A new folder in `demo-runs/` shows the real crew being killed mid-fix and resumed with stand-ins for Tirion, SonarQube, GitHub, and the models; this is not the real overnight run.

## Tests

`npm run typecheck` and `npm run test:coverage`. One test kills the crew during a fix, restarts it, and checks that no finished step ran twice. GitHub Actions runs both, then a SonarQube scan.

## Tools used to build this

- **Tirion** is the main tool. It wrote the crew's code from the prompts in [docs/PLAN.md](docs/PLAN.md).
- **Claude Code** planned the work, wrote those prompts and reviewed the result. It also wrote some fixes directly, including the diff reading, path handling, safety limits, the fixes for this repo's own SonarQube findings, and this README. Those commits are marked `Co-Authored-By: Claude`.

## License

[MIT](LICENSE)
