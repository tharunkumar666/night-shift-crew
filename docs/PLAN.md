# Night Shift Crew

Status: built. This is the design we worked from and the prompts we gave Tirion. The README describes the result. The schedule, checklists and options we did not use were removed after the build.

**Where the result differs from this plan**
- **Scout's brief** is only a note in the log. Tirion gets the issue itself: the rule, SonarQube's message, the code around it, and any reasons from a rejected try.
- **Reporter** is plain code, not an Omega agent, so no model writes the report.
- **Waiting** has a limit. A job waits at most 45 minutes in total (20 for the final check), then is put off so the night can go on.
- **Packages:** the code uses only `@future-agi/omega-core`. `omega-sdk` and `omega-memory` are installed but not used.

## Goal

A team of agents fixes SonarQube issues in a code repo overnight. Tirion makes every code change. A pull request (PR) is only marked ready when three things are true: the tests pass, the original issue is gone, and the SonarQube quality gate passes. In the morning you get an honest report and decide what to merge.

This is agent work only: a command-line program, with no web app, server or database.

**Success means**
- Every overnight code change goes through Tirion.
- No PR is marked ready until SonarQube passes it.

**It fails if**
- It repeats finished work after a restart.
- It claims a fix that didn't happen, or hides failures in the report.
- It changes the main branch without a person approving.

## Rules that shape the work

- Tirion is the main build tool. Claude Code plans, writes prompts, reviews and helps debug. The README says so.
- The code and the SonarQube project are created during the hackathon.
- The repo is public, has an open-source license, and contains no secrets.
- The run log is real and unedited. No staged demo.
- We don't change or weaken the event's quality gate.

## Two repos

| Repo | What it is | SonarQube |
|---|---|---|
| `night-shift-crew` | The agents. This is what we submit. | Gate must pass on `main` |
| Target repo | Your fork of a small open-source JavaScript or TypeScript project | Source of the issues, and checks each PR |

**The target needs**
- a permissive license
- tests that finish in under 2 minutes and pass 3 times in a row
- at least 40 open issues that our local check can reproduce, spread over at least 25 files

**Our target: [Showdown](https://github.com/showdownjs/showdown)** (MIT), a Markdown converter. PRs go to our own fork, never to the original project.

**Scanning our own repo**
- A GitHub Actions workflow runs the tests with coverage, then the SonarQube scan. SonarQube's automatic scan can't measure coverage, and the gate may require it.
- Turn automatic scanning off for this repo, because the two don't work together.
- Aim for at least 80% coverage from the first commit.

## The crew

| Agent | Job | Uses |
|---|---|---|
| Scout | Reads open issues, picks safe ones, writes a short brief for each | Omega agent, SonarQube API |
| Fixer | Hands the brief to Tirion on its own branch | `tirion --prompt` |
| Verifier | Runs tests, confirms the issue is gone, opens the draft PR, waits for the gate | Tests, local Sonar rules, `gh`, SonarQube API |
| Reviewer | Reads each diff and sends bad ones back to the Fixer with reasons. A stronger model repeats this as the final check | Omega agent, two models |
| Reporter | Writes the morning report from the log | Omega agent |

**Handoffs**: each handoff is a small saved record of who sent it, who receives it and why. For example, Scout to Fixer (the brief), Reviewer to Fixer (reasons for rejection), and Verifier to Reporter (the evidence). The log shows each one, so the teamwork is easy to see.

**Who decides:** a model can reject a change but can never pass one. Passing always needs exit codes, the local rule check and SonarQube's answer.

**Models** (chosen and tested with a tool call, Dec 22)

An everyday model does the routine work. A stronger one only makes the final check, on fixes that already passed everything else.

| Job | First choice (Amazon Bedrock) | Price per 1M tokens, in / out | Backup (NVIDIA) |
|---|---|---|---|
| Tirion, fixing issues overnight | Qwen3 Coder Next, `qwen.qwen3-coder-next` | $0.52 / $1.24 | `qwen/qwen4-35b-a3b` (9 s) |
| Scout, Reviewer, Reporter | Kimi K2.5, `moonshotai.kimi-k2.5` | $0.62 / $3.09 | `nvidia/nemotron-3.5-lightning-30b-a3b` (1 s) |
| Final check | Kimi K3.1, `global.moonshotai.kimi-k3.1` | $4.00 / $20.00 | None. The PR stays a draft marked "final check not done" |
| Tirion, building this project | Kimi K3.1, `global.moonshotai.kimi-k3.1` | $4.00 / $20.00 | GLM 5 on Bedrock, `zai.glm-5`, $1.03 / $3.30 |

- Second tries and slow regular expressions (S8786) use Kimi K3.1 (measured Dec 22: on two of them, Qwen3 Coder Next, Kimi K2.5 and GLM 5 fixed none, Kimi K3.1 fixed one).
- The Fixer and the Reviewer always use different models. On those harder fixes the final check is the same model as the Fixer, so the Reviewer, the tests, the rule check and SonarQube are the independent checks.
- If Bedrock hits a limit, runs out of credit or goes down, the crew switches to NVIDIA before it starts waiting. Tirion switches with `--build-provider-profile` and `--build-base-model`.
- Every switch is logged, and the report says which model made each fix.

## One job, step by step

Each issue is one job. Each try at it is one Omega workflow, saved to disk after every step.

1. `prepare`: make a clean worktree and branch, `night/<issue-key>`, and install packages with `npm ci`
2. `fix`: Tirion fixes this one issue, then the crew commits it
3. `test`: run the target's tests
4. `confirm`: run Sonar's own rule on the changed file and check the issue is gone
5. `review`: the Reviewer reads the diff
6. `publish`: push and open a draft PR
7. `gate`: wait for SonarQube's result on that exact commit
8. `final`: the stronger model reads the diff and all the evidence once more
9. `record`: mark the PR ready, or record why it was dropped

If a step from 2 to 8 rejects the change, the reasons go back to the Fixer for a second and final try. After that the job is dropped and appears in the report.

**Proving the fix**
- On a PR, the gate mainly judges new code, so it can pass while the old issue is still there.
- The `confirm` step uses `eslint-plugin-sonarjs`, Sonar's own rules, plus `eslint-plugin-unicorn` for S7767 and S7773, which SonarQube takes from there. The rule must flag the issue before the change and not after it, and the file must have no new findings.
- Scout only picks issues that this check can reproduce first.
- The report says "confirmed locally". It says "confirmed by SonarQube" only after you merge and `main` is scanned again.
- **Tested on this PC, Dec 21:** version 4.2.3 maps all 296 rules to SonarQube rule numbers, and told a fixed sample from an unfixed one. It needs TypeScript 5; version 7 breaks it.

**Matching the right result**: the `gate` step saves the commit it pushed and ignores any SonarQube result for a different commit. No result after 15 minutes counts as "no answer", never as a pass.

**Safety limits**
- Only one job runs at a time, with at most 4 issues per file, at least 15 lines apart, to avoid conflicting PRs.
- A diff that touches tests or SonarQube settings, or adds `NOSONAR` or an ESLint disable comment, is rejected.
- Nothing merges automatically.

## When things go wrong

**Waiting is not failing**

| Problem | What the crew does |
|---|---|
| Model usage limit reached | Switches to the backup model. If that is limited too, pauses all jobs and tries again after 5, 10, 20, 40, then every 60 minutes |
| Internet, GitHub or SonarQube down, or Tirion exit code 75 | Same waiting pattern, starting at 1 minute |
| Tirion runs out of time (exit code 143) | Counts as a failed try |
| Wrong password or expired token | Stops new jobs, logs it clearly, and still writes the report |

A paused job keeps its place and doesn't use up a try. Every wait is logged with its reason. The time spent waiting appears in the report.

**Spending limits**
- Set a monthly limit with the provider. On Amazon Bedrock, a budget can block the key, but its cost data can be up to a day late. See [Amazon Bedrock setup](SETUP.md).
- Set Tirion's own session limit in its `[limits]` settings.
- The crew has a maximum number of Tirion runs per night, 150 by default, a maximum estimated Tirion cost, $25 by default, and a 10-minute limit for each run.

**Access tokens**
- Each program starts with a short list of allowed environment variables. Tirion and the target's tests never receive the SonarQube, GitHub or Omega tokens.
- Tirion runs with `--access workspace`, so its sandbox stays on.
- The SonarQube token can only read issues and results. A separate token in GitHub Actions does the scanning.
- Remaining risk: the target's tests run as your Windows user. We only use a target we trust, and its packages are pinned by its lock file.

**Checks before the night starts**

`npm run preflight` must pass first. It checks:
- GitHub, SonarQube, Tirion and `CREW_MODEL` all answer
- the target's tests pass 3 times in a row
- at least 32 usable issues are in the queue, or the number set in `MIN_USABLE_ISSUES`
- the PC is plugged in and won't sleep
- no Windows restart is waiting

## Crash recovery

- We use Omega's `AgentWorkflowRunner`. Each `workflow.checkpointed` event is written to a temporary file, then renamed, before the next step starts. On start, the crew loads the last checkpoint and calls `runner.resume`.
- Finished steps don't run again. The step that was running when the process died **does** run again, so each step must be safe to repeat:
  - `prepare` and `fix` reset the worktree first.
  - `publish` looks for an existing PR on that branch before creating one.
  - Tirion's process ID and start time are saved, so a leftover Tirion process is stopped on restart. The start time avoids stopping an unrelated program that reused the ID.
- **Tested on this PC, Dec 21:** Omega's crash example (recipe 39, `@future-agi/omega-core` 1.9.0) was killed mid-step and resumed correctly on Windows. We don't need WSL for this part. Recipe 52's worker and supervisor parts ran, but its last section, which uses the Omega command line, failed. We use the library instead.

## The 6-hour run

The crew works through the queue, then checks SonarQube for new issues every 20 minutes until 6 hours 30 minutes have passed. Quiet periods are logged as quiet. Every line in `runs/<start time>/night.log` has a timestamp.

## Demo mode for the judges

`npm run demo` runs the kill-and-resume test with no accounts or keys. It uses the real workflow and real checkpoints, with a small sample repo and stand-ins for Tirion, SonarQube and the model.
- Every line it logs starts with `DEMO`, and it writes to `demo-runs/`, never `runs/`. It is never presented as our real run.
- GitHub Actions runs it on Linux and Windows on every push.

## Morning report

One short `report.md`:
- PRs ready for you, with links and the proof for each
- Fixes that were dropped, and why
- Crashes and where work resumed
- Hours run, time spent waiting, and jobs tried, passed and failed

## Files

```
src/
  main.ts        start, resume, 6.5-hour loop
  config.ts      settings from the environment
  night.ts       starts a night, or continues an unfinished one
  lock.ts        lets only one crew run at a time
  preflight.ts   checks before the night starts
  sonar.ts       issues, and the gate for one commit
  confirm.ts     local Sonar rule check, before and after
  tirion.ts      runs Tirion, time limit, process ID
  repo.ts        worktrees, branches, PRs
  agents.ts      Scout, Reviewer, Reporter, handoff records
  job.ts         the nine-step workflow
  waiting.ts     usage limits, outages, retry times
  process.ts     starts other programs without a shell
  child-env.ts   which variables each program may see
  store.ts       checkpoints and finished jobs
  log.ts         timestamped log
  report.ts      the morning report
  demo.ts        demo mode
  demo-dependencies.ts   stand-ins for the demo
scripts/pull-the-plug/   the scripts used for the real pull-the-plug test
test/            tests for each file, plus a kill-and-resume test
runs/            real logs and reports
docs/            this plan, the Bedrock setup guide and the demo prompt
.github/workflows/ci.yml   tests, coverage, SonarQube scan, demo
.env.example  tirion-settings.example.toml  README.md  LICENSE
```

## Known limits

- **SonarQube's Free plan** checks `main` and PRs into `main`, but no other branches. That is why the gate runs after the draft PR is opened.

## Prompts for Tirion

Run these one at a time in the `night-shift-crew` folder. Commit after each one.

**1. Foundation**
> Read docs/PLAN.md. Create a Node.js 22+ TypeScript project using TypeScript 5. Install @future-agi/omega-core, @future-agi/omega-sdk and @future-agi/omega-memory from npm; never install from the @omega scope. Build config.ts, log.ts, store.ts, child-env.ts, waiting.ts and sonar.ts with tests. Checkpoints must be written to a temporary file and then renamed. A gate result only counts if it is for the exact commit asked about. Never log tokens. Add .env.example, .gitignore, an MIT license, and a GitHub Actions workflow that runs the tests with coverage and then the SonarQube scan. Keep coverage above 80%. Plan first, then build, and run the tests.

**2. Hands**
> Read docs/PLAN.md. Build tirion.ts, repo.ts and confirm.ts with tests. tirion.ts starts `tirion --prompt` in a given folder with a time limit, passes only the variables child-env.ts allows, saves its process ID and start time, and returns the exit code and output. repo.ts makes worktrees, installs packages, pushes branches and opens draft PRs with gh against the configured fork only. confirm.ts uses eslint-plugin-sonarjs to prove that a given SonarQube rule flags a file before a change and not after it, with no new findings. Every function must be safe to run twice. Pass arguments as arrays, never as a joined shell string. It must work on Windows, including in folders with spaces in their names.

**3. The job**
> Read docs/PLAN.md. Build agents.ts and job.ts. Use Omega's defineWorkflow and AgentWorkflowRunner, following examples/cookbook/39-crash-safe-workflow in github.com/future-agi/omega. Implement the nine steps, the second try with the reasons handed back to the Fixer, the handoff records, the waiting rules and all the safety limits. A model may reject a change but never pass one. Waiting for a usage limit or an outage must not use up a try.

**4. The night**
> Read docs/PLAN.md. Build main.ts and preflight.ts: resume any unfinished job, work through the queue, look for new issues every 20 minutes, stop after 6.5 hours and write the morning report, even when the run ends early. Add a test that kills the process during the fix step, restarts it, and proves that no finished step ran twice.

**5. Demo mode**
> Read docs/PLAN.md. Build demo.ts and `npm run demo` as described under "Demo mode for the judges". Use the real job workflow and checkpoints, and replace only Tirion, SonarQube, GitHub and the model. Mark every log line DEMO and write only to demo-runs/. Run it on Linux and Windows in GitHub Actions.
