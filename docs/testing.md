# Testing

These are the testing rules that agents follow and reviewers check against. [AGENTS.md](../AGENTS.md) links here. Each rule has a number, so a review comment can cite it ("§3: tests something that no longer exists").

## 1. What a test is for

A test pins **behaviour that a user, a caller or another package relies on**. Ask: if this test failed, would someone be hurt? If only the test breaks, it isn't worth having.

Test through the public edge of the unit: store methods, HTTP routes, exported functions, tool results. Don't test private helpers or call order.

## 2. What to test

- **Rules and decisions:** when a draft can be submitted, when a fork waits for memory, which hosts the proxy refuses.
- **Refusals and edge cases.** The "refuses…" and "throws…" paths are often the most valuable tests.
- **Security promises,** one test each, named after the promise.
- **A bug that happened:** a regression test that fails on the old code. Name the behaviour, not the ticket.
- **Persistence and sync:** what survives a restart, what a second device sees.

## 3. What not to test

- **Something that no longer exists.** A check that a removed tool is gone only guards against a name nobody will bring back. Delete the code and its tests together. The exception is a removal that closed a security hole: then keep a test named after the promise (§2), such as a route that must refuse an address or a tool a separate fork must not have.
- **Code that is about to be removed,** by a decided plan: a note or an open pull request. Don't add tests for it. Delete its tests in the change that removes it.
- **Constants and plumbing:** a test that restates the implementation, getters, type-only code, pass-through wrappers. If the expected value is a copy of the line it covers (a literal, a constant, a regex copied from the source), the test usually can't fail for a reason that matters: ask what behaviour would break when it fails, and if you can't name it, don't write the test. A security promise checked against its configuration (the container's dropped capabilities, `no-new-privileges`) isn't a copy: a failure there means the hardening was removed.
- **Third-party behaviour:** the database, the web framework or Node working as documented.
- **Prompt and instruction wording.** Don't assert that a prompt, a skill file or a message template contains a sentence. The test copies the source, fails on any rewording (the fix is to paste the new wording into the test), and says nothing about whether the model obeys. A rule that shapes model behaviour has no deterministic check at this level: say so in the pull request and leave the test out. Tests that a secret or another fork's data stays *out* of a prompt are privacy rules, and they stay (see the negative-assertion rule below). Existing wording tests, such as the `toContain` checks in `run-context.test.ts`, are dropped one at a time, when their prompt changes, not in a sweep.
  - **Test the logic around the text instead:** which parts the prompt includes, in what order, and when (a section appears for a coding fork and not for another; a value from the database reaches the prompt). Pin a fixed string only when other code depends on it, such as a tag that the page parses.
  - **To make such a rule hold,** enforce it in code, for example by stripping an unwanted header where a reply is stored, and test that: input in, stored text out.
- **A negative assertion as the only check.** `not.toContain(…)` is fine when it states a **privacy or isolation rule** (a separate fork can't use the fork-listing tool; a secret stays out of the history). Otherwise pair it with a positive check or leave it out.
- **Look-alike tests.** If two tests differ only in their input, write one test with a table (`it.each`).

## 4. Size and shape

- **One behaviour per test.** Several assertions are fine when they describe the same behaviour. If the name needs "and", split it. A longer walk-through is acceptable only when the steps depend on each other, like claim, answer, finish and release.
- **Arrange, act, assert,** in that order, with a blank line between. About 5 to 25 lines.
- **Assert on whole results** (`toMatchObject`, `toEqual`) rather than many single-field checks.
- No `if` in a test body, apart from deliberate polling helpers. A loop inside one test is fine only when it checks the same promise over a fixed list, such as flags or mounts. Otherwise use `it.each`.

## 5. Names

- `describe` names the thing or the situation (`'claiming forks'`).
- `it` is a present-tense sentence about the outcome and when it happens: `'refuses to submit while a comment of the fork is open in an editor'`.
- No "should", "works" or "test". Say what happens, not which method runs.
- Name roles, not products, as [AGENTS.md](../AGENTS.md) says for all code.
- Group tests by feature. A test file is named after its unit (`runs.test.ts` for `store/runs.ts`).

## 6. Unit, e2e or container check

- **Unit tests (vitest):** every rule that runs without a browser or a live daemon: stores, routes through `createTestApp`, runner logic, the UI's pure modules.
- **e2e (Playwright):** what only a real page shows: layout, focus, selection, scrolling, flows across pages. One e2e test per user flow, not per rule.
- **Container checks** (`packages/runner/test/security-checklist.test.ts`): security promises that need a real container. They run in `pnpm test` where Docker is available, and the owner, or whoever they delegate, runs them on every PR's head before approving (§9).
- A rule covered by a unit test is not repeated in e2e, and the reverse. If both exist, keep the cheaper one unless the other covers wiring the first can't.

## 7. Fakes and helpers

- Use the shared helpers (`createTestApp`, `createTestStore`, `seedConversation`, `draft` in the backend's `test/helpers.ts`). When a second test needs the same setup, move it into a helper. A `setup()` local to one file is fine until another file needs it.
- **Time:** inject a clock; never use real timers for a rule. Polling helpers wait on a condition and have a timeout.
- **Processes, network, speech engines, containers:** use fakes that record what they were asked and can be made to fail. Never fake the unit under test.
- **Database:** a real in-memory database, not a mock.
- **Real external tools** go behind `skipIf`, with the reason in the name.
- A unit test needs no network, no home directory and no running daemon, and cleans up its temporary folders. The container checks and the real-tool tests behind `skipIf` are the exceptions: they may use the network or the home folder.

## 8. Keeping tests healthy

- A change in behaviour changes its tests in the same commit.
- **A new test fails without its change.** Revert the change, run the test, and say so.
- No `.only`, `.todo` or commented-out tests in `main`. Delete the test or write it.
- A flaky test is a bug: fix the wait or the fake. Don't add retries.
- Assert on values, so the failure diff says what was wrong.

## 9. Run on merge

Before a branch goes into `main`, run from the repo root:

1. `pnpm build`
2. `pnpm typecheck`
3. `pnpm test`: the import and offline-write checks and every package's unit tests. Without Docker (CI, or a container with no Docker inside), set `CHAT_EXPLORER_DOCKER_TESTS=0`, which skips the runner's container checks.
4. The full e2e suite, after the build: `pnpm --filter ui test:e2e`. The read-aloud tests (tagged `@speech`) run on every system. Off macOS the daemon reads aloud with a silent speech engine. On macOS it plays real speech through `say`: Chatterbox comes first in the default order, but it never counts as installed there, because the daemon's home is a new temporary folder.

CI runs 1 to 4 on every pull request, with the container checks skipped. They need Docker running and the runner image built, and fail with a clear message without Docker. So they run before the merge, not in CI: before approving a PR, the owner, or whoever they delegate, runs `pnpm --filter @chat-explorer/runner test:docker` on the PR's head on the owner's Mac and reports the result on the PR. The deploy runs them once more on the merged `main`: see [development-process.md](development-process.md). Report a skipped step; never skip one silently. On a machine that has Docker, don't set `CHAT_EXPLORER_DOCKER_TESTS=0`.
