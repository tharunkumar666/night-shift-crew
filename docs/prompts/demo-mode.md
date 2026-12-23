# Tirion prompt: demo mode

Build `npm run demo`: a kill-and-resume test that anyone can run with no accounts, keys or network. Read "Demo mode for the judges" in `docs/PLAN.md`, then `src/main.ts`, `src/job.ts`, `src/log.ts`, `src/repo.ts`, `src/confirm.ts`, `test/main-crash.test.ts` and `test/fixtures/crash-driver.mjs` before you plan.

The crew already works and has finished a real overnight run. Add the demo beside it. Do not change how the crew behaves.

## Files you may change

- Create `src/demo.ts`: starts the crew, kills it, restarts it, checks the result.
- Create `src/demo-dependencies.ts`: the stand-ins.
- Create `test/demo.test.ts`.
- `package.json`: only add the scripts `predemo` (`npm run build`) and `demo` (`node dist/demo.js`).
- `.github/workflows/ci.yml`: only add one new job.
- `README.md`: only add one short "Try the demo" section.

Do not edit, delete or rename anything else. That includes every other file in `src/` and `test/`, `package-lock.json`, `docs/`, `runs/` and `.state/`. Never open, print or change `.env`. Do not add packages. Do not search the web. Do not run `npm start`, `npm run preflight`, `git commit`, `git push` or `gh`. If the demo seems to need a change to an existing source file, stop and explain why.

## How it works

1. `src/demo.ts` creates a new folder `demo-runs/<timestamp>/`. Everything the demo writes stays inside it. Never delete or reuse older folders.
2. It makes a small sample git repo there: a few lines of JavaScript with one real SonarQube problem (`javascript:S3923`, an if/else whose branches are identical), a real passing test using `node --test`, a `package.json` and lock file with no dependencies, and a local git user name and email.
3. It starts the real `dist/main.js` as a child process. Use the existing `CREW_DEPENDENCIES_MODULE` setting to load `dist/demo-dependencies.js`.
   - Build the child's environment with `buildChildEnv('test')` plus only the settings the demo needs, so no key can reach it.
   - Run the child with the demo folder as its working directory. `main.ts` loads `.env` from the working directory, and the demo must never load the project's `.env`.
   - Point the runs, state and worktree folders inside the demo folder.
4. When the Tirion stand-in is in the middle of the fix, `src/demo.ts` kills the child with `SIGKILL`.
5. It starts `dist/main.js` again with the same folders. The crew must find its checkpoint, resume the fix and finish the job.
6. After the job is done, stop the crew cleanly the way `crash-driver.mjs` does.

## Real parts and stand-ins

- Real: `main.ts`, the job workflow, checkpoints, the lock, the report, the git worktree, the commit, the diff safety limits, the sample repo's tests and the Sonar rule check.
- Stand-ins: Tirion, the SonarQube issue list and gate, GitHub (publish and mark ready) and the two models. Use `scriptedModel` from `@future-agi/omega-core/testing`.
- The Tirion stand-in really edits the sample file, so the real tests and rule check have something to judge.

## Output

- Every line printed or logged starts with `DEMO`, including lines from the child process and the lines in the demo's `night.log`. Do this in the demo files, not in `log.ts`.
- Say clearly at the start that Tirion, SonarQube, GitHub and the models are stand-ins, and that this is not the real overnight run.
- Keep it short and easy to follow on a screen recording: started, fixing, KILLED, restarted, resumed from checkpoint, each step that ran, result.
- End with a small table showing how many times each step ran, and `DEMO PASSED` or `DEMO FAILED` with the reason.

## The demo passes only if

- The first process was really killed during the fix.
- `prepare` ran once in total. The interrupted fix started twice. Every later step ran once.
- The job finished as `ready`.
- The report says the crew recovered from a crash.

Check these from recorded events and saved files, never from assumptions. Exit with code 1 if any check fails. Give every wait a time limit, and always stop the child process, even on an error.

## Code quality

- Keep it small and simple. Reuse the existing helpers (`runCommand`, `buildChildEnv`, `CrewAgents`, `RunLogger`, `Store`, `atomicWriteFile`) instead of copying them.
- The whole demo should finish in under 60 seconds. Wait for events instead of using long fixed sleeps.
- It must work on Windows and Linux, in folders with spaces in their names. Pass arguments as arrays, never as a joined shell string.
- Cause no new SonarQube issues: no duplicated blocks, no overly complex functions, no unused code.
- `test/demo.test.ts` covers the checks (including a failing one), the `DEMO` prefix, and that keys are left out of the child's environment. New code needs at least 80% coverage. Vitest does not measure child processes, so export small functions that the tests can call directly.

## GitHub Actions

Add a separate job named `demo` that runs on `ubuntu-latest` and `windows-latest` with Node 22. Steps: checkout, set up Node, `npm ci --ignore-scripts`, `npm run demo`. Pin the actions to the same commits the existing job uses. Give it no secrets. Leave the existing job exactly as it is.

## Before you finish

Run these and fix any failure in your new files:

1. `npm run typecheck`
2. `npm run test:coverage`
3. `npm run demo`, twice in a row
4. `git status --short`, to confirm that only the files listed above changed (`docs/prompts/` is mine and already there)

Never weaken, skip or edit an existing test to make something pass. Finish with a short summary: what you built, the result of each command, and anything that is not working.
