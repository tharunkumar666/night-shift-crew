# Night Shift Crew report

- Run date: 2026-12-22T22-46-58-445
- Hours run: 29.5 minutes
- Time spent waiting: 0.0 minutes
- Jobs tried: 12; passed: 8; failed: 4
- Tirion runs: 19; estimated Tirion cost: $2.04
- Stopped: stopped by SIGINT

## PRs ready for review

- javascript:S930 in src/subParsers/makehtml/spanGamut.js (AaKeV9kM3FHRcblt1RFc): [Open PR](https://github.com/tharunkumar666/showdown/pull/1) — commit `0f9b0489c8bf7e3464e433f6a68c3c1721399389`; tests passed; issue confirmed locally; SonarQube quality gate passed for the exact commit; final review returned no objection.
- javascript:S7773 in src/subParsers/makehtml/list.js (AaKeV9jt3FHRcblt1RFC): [Open PR](https://github.com/tharunkumar666/showdown/pull/2) — commit `2b2909f3aa6525e3aeecb5a6c2a9a9b9c0622568`; tests passed; issue confirmed locally; SonarQube quality gate passed for the exact commit; final review returned no objection.
- javascript:S7773 in src/helpers/commonmark.js (AaKeV9kP3FHRcblt1RFd): [Open PR](https://github.com/tharunkumar666/showdown/pull/3) — commit `6dc9134211b7d17a5ae72ff1dd0699dd8c62d74b`; tests passed; issue confirmed locally; SonarQube quality gate passed for the exact commit; final review returned no objection.
- javascript:S7773 in src/helpers/escapes.js (AaKeV9kU3FHRcblt1RFg): [Open PR](https://github.com/tharunkumar666/showdown/pull/4) — commit `2943f5957994f2a0dc6ad74afc7d4e6f807a7d5d`; tests passed; issue confirmed locally; SonarQube quality gate passed for the exact commit; final review returned no objection.
- javascript:S7767 in src/helpers/text.js (AaKeV9ka3FHRcblt1RFj): [Open PR](https://github.com/tharunkumar666/showdown/pull/5) — commit `92919456c13d31078434f291243af46f3fd6cc6c`; tests passed; issue confirmed locally; SonarQube quality gate passed for the exact commit; final review returned no objection.
- javascript:S4036 in scripts/changelog.mjs (AaKeV9mr3FHRcblt1RGP): [Open PR](https://github.com/tharunkumar666/showdown/pull/6) — commit `e70bba25aa2605e143c7afebe4c320f9f2435bca`; tests passed; issue confirmed locally; SonarQube quality gate passed for the exact commit; final review returned no objection.
- javascript:S7773 in src/cli/cli.js (AaKeV9ki3FHRcblt1RFk): [Open PR](https://github.com/tharunkumar666/showdown/pull/7) — commit `d00939c46cc6823d5aec5b06fb38a8e3f0924287`; tests passed; issue confirmed locally; SonarQube quality gate passed for the exact commit; final review returned no objection.
- javascript:S8786 in src/subParsers/makehtml/htmlBlock.js (AaKeV9kD3FHRcblt1RFX): [Open PR](https://github.com/tharunkumar666/showdown/pull/8) — commit `473ea3da03f95952ece474c3c292050d868babb4`; tests passed; issue confirmed locally; SonarQube quality gate passed for the exact commit; final review returned no objection.

## Dropped fixes

- javascript:S7773 in src/helpers/types.js (AaKeV9kX3FHRcblt1RFi): Changed behavior: The original `isNaN(a)` coerces with global isNaN rules, while `Number.isNaN(+a)` uses different coercion. `isNaN('')` is false (empty string coerces to 0), but `Number.isNaN(+'')` is also false (0 is not NaN) - however `isNaN('123abc')` is true (coerces to NaN), while `Number.isNaN(+'123abc')` is also true. The real issue: `isNaN(undefined)` is true, but `Number.isNaN(+undefined…
- javascript:S2871 in src/cli/cli.js (AaKeV9ki3FHRcblt1RFl): before-not-flagged
- javascript:S8786 in src/subParsers/makehtml/codeSpan.js (AaKeV9jy3FHRcblt1RFK): at most 40 changed lines are allowed

## Not ready

- javascript:S8786 in src/subParsers/makehtml/hardLineBreaks.js (AaKeV9jw3FHRcblt1RFH) (final-check-not-done): final check not done ([draft PR](https://github.com/tharunkumar666/showdown/pull/9))

## Crashes and recovery

None.
