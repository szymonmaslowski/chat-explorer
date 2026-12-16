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

- **Something that no longer exists.** A check that a removed tool is gone only guards against a name nobody will bring back. Delete the code and its tests together.
- **Code that is about to be removed.** Don't add tests for it. Delete its tests in the change that removes it.
- **Constants and plumbing:** a test that restates the implementation, getters, type-only code, pass-through wrappers.
- **Third-party behaviour:** the database, the web framework or Node working as documented.
- **A negative assertion as the only check.** `not.toContain(…)` is fine when it states a **privacy or isolation rule** (a separate fork can't use the fork-listing tool; a secret stays out of the history). Otherwise pair it with a positive check or leave it out.
- **Look-alike tests.** If two tests differ only in their input, write one test with a table.

## 4. Size and shape

- **One behaviour per test.** Several assertions are fine when they describe the same behaviour. If the name needs "and", split it. A longer walk-through is acceptable only when the steps depend on each other, like claim, answer, finish and release.
- **Arrange, act, assert,** in that order, with a blank line between. About 5 to 25 lines.
- **Assert on whole results** (`toMatchObject`, `toEqual`) rather than many single-field checks.
- No loops or `if` in a test body, apart from deliberate polling helpers.

## 5. Names

- `describe` names the thing or the situation (`'claiming forks'`).
- `it` is a present-tense sentence about the outcome and when it happens: `'refuses to submit while a comment of the fork is open in an editor'`.
- No "should", "works" or "test". Say what happens, not which method runs.
- Name roles, not products, as [AGENTS.md](../AGENTS.md) says for all code.
- Group tests by feature. A test file is named after its unit (`runs.test.ts` for `store/runs.ts`).

## 6. Unit, e2e or container check

- **Unit tests (vitest):** every rule that runs without a browser or a live daemon: stores, routes through `createTestApp`, runner logic, the UI's pure modules.
- **e2e (Playwright):** what only a real page shows: layout, focus, selection, scrolling, flows across pages. One e2e test per user flow, not per rule.
- **Container checks** (`packages/runner/test/security-checklist.test.ts`): security promises that need a real container. They run in `pnpm test`.
- A rule covered by a unit test is not repeated in e2e, and the reverse. If both exist, keep the cheaper one unless the other covers wiring the first can't.

## 7. Fakes and helpers

- Use the shared helpers (`createTestApp`, `createTestStore`, `seedConversation`, `draft` in the backend's `test/helpers.ts`). When a second test needs the same setup, move it into a helper. A `setup()` local to one file is fine until another file needs it.
- **Time:** inject a clock; never use real timers for a rule. Polling helpers wait on a condition and have a timeout.
- **Processes, network, speech engines, containers:** use fakes that record what they were asked and can be made to fail. Never fake the unit under test.
- **Database:** a real in-memory database, not a mock.
- **Real external tools** go behind `skipIf`, with the reason in the name.
- A test needs no network, no home directory and no running daemon, and cleans up its temporary folders.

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
3. `pnpm test`: the import and offline-write checks, every package's unit tests, and the runner's 10 container checks. Those need Docker running and the runner image built, and fail with a clear message without Docker.
4. The full e2e suite, after the build: `pnpm --filter ui test:e2e`.

A merge needs all four green. Report a skipped step; never skip one silently. `CHAT_EXPLORER_DOCKER_TESTS=0` skips the container checks and is only for places where Docker can't run, such as a coding fork's container. It is never a reason to skip them on a machine that has Docker.
