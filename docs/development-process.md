# How changes reach `main`

Every change reaches `main` through a pull request. A fork writes the change and opens the PR. CI checks it, an independent review passes its exact head (§4b), the owner approves it if it touches a CODEOWNERS path, and GitHub merges it. Nothing is pushed to `main` directly.

## 1. Work on a branch

- Name it `fork/<fork id>/<topic>`. Push only your own branches, never `main` or another fork's branch, and never force-push a branch you didn't create.
- Before opening the PR, rebase onto the current `main` and run the checks from `AGENTS.md`. CI runs them again, but it shouldn't be the first to find a failure.
- Never change `.github/workflows` from a fork. CI changes come from the owner, or whoever they delegate.
- Sign every commit: see [Signed commits](#signed-commits).

### Signed commits

`main` accepts only commits with a signature GitHub verifies. That covers every commit a PR brings in, not only the merge commit GitHub makes: before merging, GitHub checks each commit from the PR's branch. One unverified commit blocks the PR until it is recreated: one with no signature, and also one signed with `noreply@anthropic.com` as its committer, which GitHub shows as `unknown_key`.

GitHub verifies an SSH signature against the commit's **committer**: the key must be a signing key on the account whose verified email is the committer's. So:

- **The owner is the author and the committer** of every commit, as the signing key's `committer` in the runner config sets them. Commit with plain `git commit`, and never set another author or committer (`--author`, `user.name`, `user.email`, `git -c user.*`, `GIT_AUTHOR_*`, `GIT_COMMITTER_*`). A commit with `noreply@anthropic.com` as its committer shows as unverified (`unknown_key`), even when signed.
- **The fork is credited with a trailer** at the end of the message: `Co-Authored-By: Claude (<fork id>) <noreply@anthropic.com>`.
- **Never pass `--no-gpg-sign`.**

Where the key comes from:

- **A coding fork:** the runner's signing credential ([runner-github-credential.md](runner-github-credential.md#2-make-a-signing-key-optional)). Every coding fork that pushes needs it ticked under Credentials. Without it, git has no identity and doesn't sign. The agent then stops and reports it instead of setting `user.name` and `user.email` itself.
- **The owner's terminal session:** the same key, from `~/.chat-explorer/runner/secrets/signing-key`, for this repository only:

  ```sh
  git config gpg.format ssh
  git config user.signingkey ~/.chat-explorer/runner/secrets/signing-key
  git config commit.gpgsign true
  ```

  With the owner's name and email as author and committer, and the trailer as above.

To check a pushed commit: `gh api repos/<owner>/<repo>/commits/<sha> --jq .commit.verification` shows `"verified": true`. Check each commit of a branch, not only whether it has a signature.

To fix a branch's unverified commits, recreate each one on the same parent with the same tree, with the owner as author and committer, signed, and the `Co-Authored-By: Claude (<fork id>) <noreply@anthropic.com>` trailer added to its message. Then force-push with `--force-with-lease`. In a fork with the signing key, this does that for the newest commit, keeping its message and signing it, since author and committer come from the key's config:

```sh
git commit --amend --reset-author --no-edit --trailer "Co-Authored-By: Claude (<fork id>) <noreply@anthropic.com>"
```

## 2. Open the pull request

Open it with `gh pr create` against `main`. The description says:

- **What and why,** in two or three lines.
- **Fork:** the fork id that made it.
- **Migration:** yes or no. If yes, the deploy backs up the database first.
- **Runner restart:** whether the change needs one. A restart closes every running fork container.
- **After deploy:** one concrete step to check that it works.

Then turn on auto-merge with `gh pr merge --auto --merge`, so the PR merges as soon as its requirements are met (§4). Use merge commits: the repository allows no squash or rebase merges.

**Always turn on auto-merge, with no exceptions,** even when you think the owner should check something first. Auto-merge never skips a requirement. Without it, a PR that met them sits unmerged until someone notices. If the owner should check something before approving, say so in the PR description and in your report, and still turn auto-merge on.

Then check that it took effect: `gh pr view <number> --json autoMergeRequest` shows a non-null `autoMergeRequest`. Say "auto-merge: on" in your report.

## 3. CI

`.github/workflows/ci.yml` runs on every pull request and every push to `main`, on Ubuntu. Three jobs start at once, each after `pnpm install --frozen-lockfile`:

- **typecheck:** `pnpm typecheck`
- **unit-tests:** `pnpm test`, with `CHAT_EXPLORER_DOCKER_TESTS=0`
- **e2e:** `pnpm build`, then `pnpm --filter ui test:e2e`

Typecheck and unit tests read the TypeScript sources, so they don't need the build. A fourth job, **checks**, waits for the three and passes only if all of them succeeded. It's the one check the ruleset requires, so adding or renaming a job doesn't touch the ruleset.

CI doesn't cover the runner's Docker security checklist (`pnpm --filter @chat-explorer/runner test:docker`). It expects Docker Desktop, so CI can't run it. Before approving a PR, the owner, or whoever they delegate, runs it on the PR's head on the owner's Mac and reports the result on the PR. The deploy runs it once more on the merged `main` (§5). A self-hosted Mac CI runner could automate this later.

The read-aloud e2e tests (tagged `@speech`) run everywhere. Off macOS, CI included, they use a silent speech engine, so they check the player and the speech route but not real speech. On macOS the e2e daemon plays real speech through `say` (Chatterbox never counts as installed in its temporary home), so the owner's e2e run before a deploy covers the real path: a `say` render served as `audio/mp4` and played by the page. The backend's "macOS speech" tests, which also run only on a Mac, check that `say` detects the language and renders audio.

## 4. Review and merge

- The owner reviews the PR, or asks a fork to review it. A review comment opens a thread. The author answers and resolves it.
- Before approving, the owner waits for the report that the container checks passed on the PR's head. A PR that touches nothing the checks cover still gets the run: it's cheap.
- On a PR that touches a CODEOWNERS path, the owner approves on GitHub. With auto-merge on, GitHub merges once CI and `agent-review` pass and every thread is resolved.
- A fork never approves or merges, and never merges by hand.
- **The reviewer also asks:** does the change put instructions for using the app into `AGENTS.md` or `docs/`? Those belong in the app's prompts (see `AGENTS.md`, "What belongs in this file and in docs/").

The ruleset on `main` enforces this:

- A pull request. The `checks` job passes, the `agent-review` check passes (§4b), and review threads are resolved.
- Merge commits only, no force pushes, no deletion.
- Every commit signed, with a signature GitHub verifies. Auto-merge waits for that like any other rule.
- Only the repository admin can bypass it, and only for pull requests.

**It asks for no approval, except from a code owner:** a PR that touches a CODEOWNERS path needs the owner's approval, and a new push dismisses an earlier one. Every PR needs `agent-review`, so a PR that didn't pass the review, a PR the owner opens themselves included, merges only with the owner's bypass.

## 4b. The factory route

A change can reach `main` without the owner's approval only when an independent review approved its exact head. That is the `agent-review` check: a pull request that skips the owner's approval must carry it, and it may be posted only on the head the review approved, from a repository that was clean then. Nothing the pull request's author holds can post it. A pull request that touches a CODEOWNERS path still needs the owner.

1. The work goes through the review before the pull request: a builder and an independent reviewer go back and forth until no finding is left open, nits included. Nothing that didn't pass that review gets the check.
2. The reviewed head is what lands: the pull request is opened from it, with nothing committed after the review.
3. Only then is `agent-review` posted, on that head. Any later push needs a new review, or the owner's bypass.

In Chat Explorer this is the factory: [runner.md](runner.md#factory-runs) has how it runs, and [the review gate](runner.md#the-review-gate) how the check is posted.

**In the ruleset.** `main.json` requires `agent-review`, pinned to the review App (`integration_id` 6438602), with:

- `required_approving_review_count`: 0;
- `require_code_owner_review`: true, so a pull request touching a CODEOWNERS path still needs the owner;
- `require_last_push_approval`: false, since the check is bound to one head and a new push dismisses an approval anyway.

The pin is what makes the check mean anything: unpinned, any App with Checks write, CI included, could post it. Never lower the approvals without the pinned check.

## 4a. Repository settings as code

The ruleset and the merge options live in `.github/settings`: `repository.json`, and one file per ruleset under `rulesets/`, in the format of GitHub's API. Those files are the whole list. A ruleset GitHub has and no file names gets deleted, so changes made in the web UI don't last.

A change to them goes through a PR like any other. After it merges, the owner applies it from a clone of `main`, with an admin token in `GITHUB_TOKEN` or a `gh` login:

```sh
pnpm github:settings           # shows what differs; exits 1 if anything does
pnpm github:settings --apply   # makes GitHub match the files
```

Always run the dry run first, and read every `delete` line before `--apply`. `--apply` makes one change at a time: the repository settings, then each ruleset. If one fails, the earlier ones stay applied. Run the dry run again to see what is left.

Run the first one before each deploy as well, to spot changes made by hand. No workflow runs it: a workflow would need an admin token, and could then loosen `main`'s protection.

`.github/CODEOWNERS` names the paths that decide how code reaches `main` and what a coding fork's container may do. GitHub requests the owner's review on any PR that touches them, unless the owner opened it.

## 5. Deploy

Merging doesn't change the running app. The daemon runs the build in the repository on the owner's Mac. After a merge, the owner, or whoever they delegate, deploys. The deploy:

1. fetches `main` and fast-forwards;
2. waits until no fork is answering;
3. backs up the database if the merge brings a migration;
4. runs `pnpm install` and `pnpm build`;
5. runs the Docker security checklist;
6. restarts the daemon and checks `/api/health`.

If a step fails, it stops and reports. A broken change is undone by a revert PR.
