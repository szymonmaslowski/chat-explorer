# How changes reach `main`

Every change reaches `main` through a pull request. A fork writes the change and opens the PR. CI checks it, the owner approves it, and GitHub merges it. Nothing is pushed to `main` directly.

## 1. Work on a branch

- Name it `fork/<fork id>/<topic>`. Push only your own branches, never `main` or another fork's branch, and never force-push a branch you didn't create.
- Before opening the PR, rebase onto the current `main` and run the checks from `AGENTS.md`. CI runs them again, but it shouldn't be the first to find a failure.
- Never change `.github/workflows` from a fork. CI changes come from the owner or the main fork.

## 2. Open the pull request

Open it with `gh pr create` against `main`. The description says:

- **What and why,** in two or three lines.
- **Fork:** the fork id that made it.
- **Migration:** yes or no. If yes, the deploy backs up the database first.
- **Runner restart:** whether the change needs one. A restart closes every running fork container.
- **After deploy:** one concrete step to check that it works.

Then turn on auto-merge with `gh pr merge --auto --merge`. Use merge commits: the repository allows no squash or rebase merges.

## 3. CI

`.github/workflows/ci.yml` runs on every pull request and every push to `main`, on Ubuntu:

- `pnpm install --frozen-lockfile`
- `pnpm build`
- `pnpm typecheck`
- `pnpm test`, with `CHAT_EXPLORER_DOCKER_TESTS=0`
- `pnpm --filter ui test:e2e`

CI doesn't cover two things:

- **The runner's Docker security checklist** (`pnpm --filter @chat-explorer/runner test:docker`). It expects Docker Desktop, so it runs on the owner's Mac before a deploy.
- **The read-aloud e2e tests,** tagged `@speech`. They need macOS speech. Off macOS, the Playwright config leaves them out.

## 4. Review and merge

- The owner reviews the PR, or asks a fork to review it. A review comment opens a thread. The author answers and resolves it.
- The owner approves on GitHub. With auto-merge on, GitHub merges once CI passes and every thread is resolved.
- A fork never approves or merges, and never merges by hand.

The ruleset on `main` enforces this:

- A pull request with 1 approval, and the approval of its most recent push. A new push dismisses an earlier approval.
- The `checks` job passes.
- Review threads are resolved.
- Merge commits only, no force pushes, no deletion.
- Only the repository admin can bypass it, and only for pull requests.

## 5. Deploy

Merging doesn't change the running app. The daemon runs the build in the repository on the owner's Mac. After a merge, the owner tells the main fork to deploy. It then:

1. fetches `main` and fast-forwards;
2. waits until no fork is answering;
3. backs up the database if the merge brings a migration;
4. runs `pnpm install` and `pnpm build`;
5. runs the Docker security checklist;
6. restarts the daemon and checks `/api/health`.

If a step fails, it stops and reports. A broken change is undone by a revert PR.

## Not in place yet

- **The GitHub App.** Today forks push with an SSH deploy key ([runner-github-credential.md](runner-github-credential.md)), which can't open PRs. The App will replace it: it pushes, opens PRs and turns on auto-merge, with no permission to change workflows. Until then the owner opens PRs from pushed branches.
- **Signed commits.** If the runner config holds a signing key, the runner will mount it into the container and set up git to sign every commit with it. Without one, commits are unsigned.
- **The ruleset above** replaces today's one, which restricts updates to `main`.
