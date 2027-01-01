# Working in this repo

This file is for coding agents: Claude Code (through `CLAUDE.md`), Codex, and any other agent, including the coding forks the app runs in Docker. The README explains what the app is and how to set it up. Its Development section has the commands and the package layout.

## What belongs in this file and in docs/

- **`AGENTS.md` and `docs/` describe how to work on this repository:** building, testing, code style, and how a change reaches `main`. Every agent that works on the code reads them, inside the app or not: Codex, a local Claude Code session, the factory's Builder and Reviewer.
- **How an agent uses Chat Explorer's own features** goes in the app's prompts (`packages/backend/src/store/run-context.ts` and `packages/runner/src/claude-engine.ts`), not here. That covers its tools, the main fork's role, and settings in the UI.
- **Docs may describe app features as code,** as `docs/runner.md` describes the factory, because agents build those features.

## Before you report work as done

- **Commit everything you finish.**
  - Never leave uncommitted changes, even at the end of a turn.
  - **Sign every commit, as GitHub verifies it.** `main` accepts only commits GitHub shows as Verified. Commit with plain `git commit`, as the identity git already has: the owner, set by the fork's signing key, as both author and committer. Credit yourself with a trailer at the end of the message: `Co-Authored-By: Claude (<fork id>) <noreply@anthropic.com>`. Never set an author or committer (`--author`, `user.name`, `user.email`, `git -c user.*`, `GIT_AUTHOR_*`, `GIT_COMMITTER_*`), since GitHub checks the signature against the committer, and never pass `--no-gpg-sign`. If git has no identity (`git config user.email` prints nothing), don't set one yourself: stop and report it. How the signing is set up: [docs/development-process.md](docs/development-process.md#signed-commits).
  - Use small commits, one per step.
  - Don't push unless you are asked to.
- **Run the checks:**
  - `pnpm build`
  - `pnpm typecheck`
  - `pnpm test`: the import and offline-write checks, unit tests, and the runner's container checks
  - the e2e suite: `pnpm --filter ui test:e2e`
  - CI runs the same checks on every pull request. Run them first anyway.
- **Report the test counts,** and name every failing test. Off macOS, the read-aloud e2e tests (tagged `@speech`) are left out because there is no macOS speech. Where Docker isn't available, `CHAT_EXPLORER_DOCKER_TESTS=0` skips the container checks; they run on the owner's Mac before approval.
- **Follow [docs/testing.md](docs/testing.md)** for what a test should check, how to name and size it, and which kind to write.
- **Make each new test fail without its change.** Check that by reverting the change and running the test, and say that you did.
- **Format the files you change** with `npx prettier --write`. `pnpm format:check` may flag files you didn't touch. Leave those alone.

## Rules the checks enforce

- **Package boundaries.** The packages reach each other only along the lines in the README's table. Run `pnpm check:imports`.
- **Writes from the web UI go through the outbox,** so they survive going offline. Read [docs/offline-writes.md](docs/offline-writes.md) before adding or changing anything the page saves. Run `pnpm check:offline-writes`.

## Rules no check enforces yet

- **Changes reach `main` through a pull request,** which merges once an independent review passed its exact head (the `agent-review` check), and the owner approved it if it touches a CODEOWNERS path: see [docs/development-process.md](docs/development-process.md).
  - Push only branches named `fork/<fork id>/<topic>`. Never push `main` or another fork's branch, and never force-push a branch you didn't create.
  - Never approve a PR or merge one by hand: turn on auto-merge, and the PR merges once its requirements are met. Never change `.github/workflows` from a fork.
  - Always turn on auto-merge, even when the owner should check something first: auto-merge never skips a requirement. Say what to check in the PR, and confirm auto-merge is on in your report. See [docs/development-process.md](docs/development-process.md#2-open-the-pull-request).
  - Pushing needs the GitHub credential: see [docs/runner-github-credential.md](docs/runner-github-credential.md).
  - **GitHub's rules for `main` are files in `.github/settings/`, and those files are the whole list.** `main` needs a PR, commits GitHub shows as Verified, resolved threads, and the `checks` job and the `agent-review` check; a PR that touches a CODEOWNERS path also needs the owner's approval (a new push dismisses it). It allows only merge commits, no force pushes and no deletion. Only the owner can bypass it, and only for PRs: that is how a PR without an agent review merges. Only the owner applies the files: they run `pnpm github:settings` for a dry run, then `pnpm github:settings --apply`. A fork may change `repository.json` and the files under `rulesets/` in a PR, but never calls the GitHub API to change settings or runs `--apply`. See [docs/development-process.md](docs/development-process.md#4a-repository-settings-as-code).

- **Every delete button asks to confirm.** Use `ConfirmButton`.
- **Database changes are migrations** in `packages/backend/src/db/schema.ts`. Add them; never edit an old one. The deploy backs up the database before the daemon runs a new migration.
- **Never print or commit a token or key.** That includes the Claude token in `~/.chat-explorer/runner/` and anything under `~/.ssh`.
- **Don't override the machine's own settings** for npm, Docker, git or the shell to get past a block. Report the block instead.

## Code style

- Match the style of the file you're in.
- Touch only what the task needs: no drive-by refactors.
- **Leave the code you touch a little cleaner than you found it, without big refactors.** This is the Boy Scout rule.
  - In the lines you already change, or right next to them, fix a vague name, delete a dead line or a stale comment, or tidy a small mess.
  - Keep a clean-up small and put it in its own commit. Anything bigger isn't part of the task: report it instead of doing it.
- Use full, descriptive names. Avoid abbreviations, including in type parameters.
- **Name things by their role, not by a product or vendor.** In identifiers, types, comments, file names and test names, use general terms such as agent, engine, model, provider, registry or speech engine. Don't write Claude, Anthropic, Haiku, Docker Desktop, GitHub or macOS where a role word says the same. This covers every area: the model, the container engine, the git host, the speech engine and so on.
  - A product name is fine in three places:
    - the one adapter that talks to that product, such as the code that runs the `claude` command;
    - a value the outside world fixes: a binary name, a model id, an API path, `CLAUDE.md`, a plugin manifest;
    - user-facing docs and UI text that tell someone what to install or sign in to.
  - Anywhere else, name the role. Existing code that breaks this rule gets renamed when you touch it, within the Boy Scout rule above. Don't start a repo-wide rename.
- **One concept, one name,** from the database and backend through the `shared` types to the UI. When the UI says a different word than the code, rename it in the code: don't map one term to another. A label map in the UI is fine only when it adds something: it turns an identifier into a phrase (`waiting_limit` → "waiting for the limit"), it combines several facts into one display state, or it translates. A map that only swaps a word for a synonym is a smell, and the fix goes at the root. For example, the session status is `working` and `paused` in the code, because that's what the page shows.
- **Except for the shared timestamp columns.** Wherever a table has `created_at` or `updated_at` (`createdAt` and `updatedAt` in the types), they keep those names, even where the page calls the moment something more specific. The shared pattern across the schema matters more here than one name per concept. Say what the moment means in a comment on the field instead. For example, a fork Brief's `updatedAt` is when it was last written or confirmed unchanged, which the Brief view shows as "Last confirmed unchanged" when a confirmation came after the writing. A moment of its own, such as `archived_at` or `written_at`, gets a name of its own.
- **Scripts live in their own files, not in template strings.** Code that another process runs gets a real file, such as `.mjs`, so the editor, linter and formatter see it. Pass it values through environment variables or arguments, and read the file with `fs` if it must be loaded.
- Before writing a helper, look for one that already does the job, in this package and the ones next to it.
- Write comments only for the reason behind something the code can't show, never for what the code does.
- Avoid loose types (`any`, `unknown`, `Record<string, unknown>`) unless they're required. Don't annotate return types that inference already gets right.
- Write prose, comments and docs in British English, unless the file already uses another spelling.
