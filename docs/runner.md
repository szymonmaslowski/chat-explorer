# The daemon and the runner

How the two processes work together: who starts whom, what they say to each other, when the backend counts the runner as online, how they stop, and what to check when something goes wrong. The README covers setting the runner up and its config file.

- **The daemon** (`packages/cli/src/daemon/main.ts`) runs the backend: the database, the API, the web UI and the tools listener. launchd starts it at login (`~/Library/LaunchAgents/local.chat-explorer.daemon.plist`).
- **The runner** (`packages/runner/src/main.ts`) is a second Node process, the daemon's child. It claims forks that need an answer and runs each one's engine in a container. It talks to the backend only over HTTP, never through the database, so a backend elsewhere could use it later. What the engine does with a fork's sessions is in [engines.md](engines.md).

```mermaid
flowchart LR
  launchd -->|starts, restarts on a non-zero exit| daemon
  daemon -->|spawns, with an IPC channel and CHAT_EXPLORER_RUNNER_ID| runner
  runner -->|HTTP on the main port: claim, lease calls, reports| daemon
  runner -->|docker run, one per fork| containers
  containers -->|job tools, through the egress proxy| tools[daemon's tools port]
```

## Starting

1. The daemon reads `~/.chat-explorer/config.json`. Only with `runner.enabled: true` does it start a runner, once the backend listens.
2. `superviseRunner` (`packages/cli/src/daemon/runner-supervisor.ts`) spawns `node runner/dist/main.js` with:
   - **stdout and stderr** appended to `~/.chat-explorer/runner.log`;
   - **an IPC channel** to the daemon (see [Stopping](#stopping));
   - **environment:** `CHAT_EXPLORER_HOME`, `CHAT_EXPLORER_PORT`, `CHAT_EXPLORER_TOOLS_PORT`, `CHAT_EXPLORER_RUNNER_MAX_PARALLEL` and `CHAT_EXPLORER_RUNNER_IDLE_MINUTES` from `runner.maxParallel` (default 5) and `runner.idleMinutes` (default 5), and a fresh `CHAT_EXPLORER_RUNNER_ID` (see [One runner per daemon](#one-runner-per-daemon)). The runner refuses to start without these: start it through the daemon.
3. The runner checks the installed Claude Code version and builds its image if needed, starts the egress proxy, and reads its own config, `~/.chat-explorer/runner/config.json`. It reads that file only here, so a change needs a daemon restart. It sizes coding containers from Docker's memory (see [Memory](#memory)) and fetches the first GitHub App tokens. Then it logs `Runner started with <image>, coding …` and starts claiming.
4. **Restarts.** If the runner exits while the daemon is up, the supervisor starts it again after 5 s, then after 30 s for each quick crash after that. A runner that ran for over a minute counts as healthy again, so its next crash restarts after 1 s. Each start gets a new runner id.

## What the runner asks the backend

Every call goes to `/api/runner/*` on the main port, with the machine token (`~/.chat-explorer/runner/machine-token`) as a bearer token and the runner id in the `x-runner-id` header. The routes are in `packages/backend/src/api/runner-routes.ts`, and the client is `packages/runner/src/client.ts`.

| Call | When | What it's for |
|---|---|---|
| `claim` | in a loop, a long poll of up to 30 s, while the runner has a free slot (`maxParallel`) or an idle fork | Takes one fork that needs an answer, with a lease. A full runner with no idle fork stops claiming until a slot frees or a fork goes idle (see [Slots](#slots)). |
| `note-topics` | in a loop, a long poll of up to 30 s | Notes saved without a topic, for the runner to name. |
| `brief-writes`, `brief-writes/:forkId` | in a loop, a long poll of up to 30 s | Briefs the writer writes apart from a fork's run, as for the fork a split took messages from ([forks.md](forks.md#after-the-transaction)), and the replies. |
| `forks/:id/heartbeat` | every 20 s per fork it holds | Extends the fork's lease by 60 s. The answer says whether you pressed Stop. |
| `forks/:id/input` | in a loop per fork, a long poll of up to 30 s | New messages, a stop, a restart, and changed fork settings. |
| `forks/:id/context`, `turn/start`, `turn/finish`, `answer`, `activity`, `activity/:activityId/result`, `session`, `usage`, `background-tasks`, `waiting`, `waiting-memory` | as the engine works | The fork's history, and what the engine does: a tool call's step, then what the call returned. `background-tasks` lists the commands the engine runs in the background, each time the set changes; while any runs, the runner keeps the fork's container, neither idle nor stuck, and a turn the engine then starts by itself is opened and posted like any other. `turn/finish` carries where the session stood ([engines.md](engines.md)). |
| `forks/:id/workspace-copied`, `workspace-size` | after copying a workspace the lease asked for; after each turn of a coding fork | That the workspace is copied from another fork, or why it failed ([forks.md](forks.md#the-workspace-of-a-coding-fork)); the workspace's size, for the split's confirmation. |
| `forks/:id/session-unusable` | a session copy or cut the lease asked for can't be made | Gives the lease back and drops the fork's session, so its next run starts a new one ([engines.md](engines.md#when-an-operation-fails)). |
| `forks/:id/release`, `stopped`, `fail` | when a fork's container goes, or a claimed fork can't start | Gives the lease back: idle or not started, stopped by you, or failed. |
| `capacity` | every 15 s | Docker memory free for coding forks, for the page. |
| `capabilities` | every 30 s | What the runner's config allows, for the fork settings, and whether its engine can copy and cut sessions, for splits. |
| `factory/claim`, `factory/:id/…` | a long poll while a slot is free, then per run | Factory runs: see [Factory runs](#factory-runs). |
| `gates/claim`, `gates/:id/verdict` | a long poll, with the review App configured | The review gate: see [The review gate](#the-review-gate). |

**Leases.** A claim gives the runner the fork for 60 s, and each heartbeat extends that. A fork whose container is idle is still held, with heartbeats going, until it has been idle for `idleMinutes`, or until a waiting fork takes its slot (see [Slots](#slots)).

- A lease that runs out without being given back belongs to a runner that died. The next claim counts that as a failed attempt. If the fork was mid-turn, the claim also marks it **cut off**, and the engine is told to check its work and carry on (`cutOffNotice` in `runner.ts`). A finished turn clears the mark. A release keeps it, so a fork given back before its turn started is still resumed as cut off.
- After 3 failed attempts, the fork stops being claimed and shows Retry.
- A runner that slept through its lease keeps it, unless another runner claimed the fork in the meantime. In that case its calls get `409 stale_lease`, and it ends that fork's engine.

## Slots

The runner answers up to `maxParallel` forks at once, one container each. A fork keeps its slot while it answers, and while it's idle, for up to `idleMinutes` after its last turn, so its next message starts at once.

When every slot is taken and a fork goes idle, the claim loop wakes and claims again. When it gets a fork:

1. It picks the fork idle longest (`ForkWorker.idleSince()`). A fork that is answering, still starting, or hasn't answered yet is never picked.
2. It closes that fork's engine and waits for its slot to free. The fork is released, and its next message starts a new container that resumes the same session.
3. It starts the claimed fork in that slot.

If no fork is idle any more, because the idle one got a message in the meantime, or if the runner was stopped while the idle fork closed, the claimed fork is released unanswered. It waits for the next free slot, and its cut-off mark stays. A forced stop (see [Stopping](#stopping)) releases nothing: that lease runs out within 60 s, like the others, and the fork counts one failed attempt and resumes as cut off.

So a message waits only while no fork is idle. A coding fork may then still wait for memory.

## Memory

At start, the runner reads Docker's memory once (`codingMemory` in `packages/runner/src/memory-gate.ts`). A change in Docker Desktop needs a daemon restart.

- **The cap per coding container** is `coding.memory` from the runner's config when set. Otherwise it is twice an even share of what Docker can spare among `maxParallel` forks, at least 4 GB and at most all of it. "Spare" is Docker's memory minus 1.5 GB kept for the egress proxy and chat forks. Only with `maxParallel` 1 does a fork get all of it.
- **A new coding container starts** while Docker has 2.5 GB free, measured, not added up from the caps. Otherwise the fork waits for memory (`waiting-memory`), and the runner checks again every 10 s and whenever a coding fork lets go.
- **A warning** goes to `runner.log` at start when Docker fits fewer coding forks building at once than `maxParallel`, counting 2 GB per fork, and says how much memory Docker needs. Following it silences it: the advice adds 1 GB for the VM's own use and rounds up to a whole GB.

The README's "Running many forks" section has the numbers measured on this repository and the settings to change.

## Factory runs

A coding fork's agent calls `start_factory(task)`, and a **Builder** and a **Reviewer** take turns on the fork's workspace until the review leaves no finding open, nits included, or 5 review rounds pass (`factoryRoundLimit` in `packages/shared/src/factory.ts`). The daemon stores each run in `factory_runs` and applies every transition; the runner drives it (`packages/runner/src/factory/factory-worker.ts`).

```mermaid
stateDiagram-v2
  [*] --> Building: start_factory
  Building --> Reviewing
  Reviewing --> Fixing: findings open
  Fixing --> Reviewing
  Reviewing --> Done: approved, nothing open
  Building --> Stopped
  Reviewing --> Stopped: round limit, failure
  Fixing --> Stopped
  Done --> [*]
  Stopped --> [*]
```

- **Claims.** The runner claims runs with `factory/claim`, a long poll like `claim`, into the same `maxParallel` slots as forks, taking the slot of the fork idle longest when none is free. A run holds its slot while its phases run, one container at a time, and each phase container waits for memory like a coding fork. `factory/:id/heartbeat` extends the run's 60 s lease and brings the fork's `stop_factory`; `factory/:id/report` sends what a phase did; `factory/:id/session` records a phase's session; `factory/:id/release` gives back a run claimed with no room for it.
- **Waiting for the fork.** A run is claimable only while nothing that can write holds its fork: the turn that called `start_factory` has ended and its container let go, or the fork's container got its context with `workspaceReadOnly` and mounts the workspace read-only. `start_factory` is refused in a fork a terminal session answers, since no mount can make that read-only.
- **Done means what was reviewed.** The Done scan must match the scan the approving review saw, in every repository's head, remotes, cleanliness and uncommitted content (a fingerprint of a dirty repository's changes) and in the files outside them. Anything that moved stops the run failed. A repository counts as clean only when its status lists no change to a tracked file, every file of its head is in the working tree as committed, and no untracked file is left after the ignore rules described under **Scans**. The head's files are hashed without filters, whatever the index's flags say. The fingerprint covers the path and content of every untracked file left.
- **Restarts.** A run's lease that runs out goes to the next runner, which runs the cut-off phase again, resuming its session. A runner that stops kills its phase and leaves the run as it is.
- **The end.** Done and Stopped each add a message under `**From the factory:**` to the fork, which wakes it. The fork's own container, read-only during the run, gives way to a writable one at its next turn.

**The phases.** Both run `claude -p` on Opus in a container from the runner's image, named `chat-explorer-phase-<fork id>` (`phaseDockerArguments` in `claude-engine.ts`). Neither gets an MCP config, a tools token or a credential, save the Builder's signing key. Their prompts are `packages/runner/prompts/factory-builder.md` and `factory-reviewer.md`, appended to Claude Code's own. Each fork has one Builder and one Reviewer session, under `~/.chat-explorer/runner/forks/<fork>/factory/`, resumed across rounds and runs until `start_factory(task, fresh: true)`.

| | Builder | Reviewer |
|---|---|---|
| Workspace | read-write, at the fork's path | read-only, at the fork's path |
| Other mounts | the fork's signing key, read-only, when it has one | its own `/tmp`, from `forks/<fork>/factory/reviewer-tmp` |
| Tools | Bash, Read, Edit, Write, Glob, Grep, TodoWrite | Bash, Read, Glob, Grep, TodoWrite |
| Reply | `{summary, checks, answers}` | `{verdict, summary, previous, findings}` |

A reply that isn't the JSON gets one retry, then the run stops failed. An `approved` with any finding still open counts as changes requested. An earlier finding the Reviewer doesn't mark resolved stays open.

**Why a phase stopped.** Phase containers run without `--rm` (`phaseContainerArguments` in `claude-engine.ts`), so the container runtime still has a container once it stops and can say why. When a phase's process exits, or fails to start, the engine reads the container's state with `docker inspect`: whether the kernel killed it for going over its memory limit (`OOMKilled`), and its exit code, from which a signal follows (128 plus its number, so 137 is SIGKILL). It then removes the container whatever the reading gave, a failed inspect included (`inspectAndRemove` in `packages/runner/src/factory/phase-exit.ts`). A container never blocks the next phase's name: `startPhase` first removes any container left under it, and a runner that starts removes every phase container, since none of its phases runs yet. The phase's record keeps the exit code, the last 10 lines of its standard error, whether it ran out of memory, the memory limit and the signal. A sleep watch ticks every 10 s during a phase and flags a wall-clock jump of a minute or three ticks, whichever is longer, which timers that don't run while the computer sleeps explain (`sleep-watch.ts`). The failure is worded for a person, such as "out of memory (6 GB limit)", "killed by SIGKILL" or "exited with code 1:" with the end of its standard error, adding that the computer slept when it did, in the phase's record and the run's stop detail (`phase-failure.ts`).

**Resuming once after a stopped container.** A container that stops before its phase answers doesn't stop the run at once when the host likely stopped it: when the sleep watch saw the computer sleep during the phase, or when the container gave exit code 0 or none, no signal and nothing on its standard error. A container the kernel killed for memory never resumes, sleep or not: it crashed, and would again. The worker then starts the phase's container again in the same session, once, and tells it `resumeNote` in `factory-worker.ts`: that it was stopped, probably by the host sleeping, and should check its work in the workspace and carry on. The phase keeps one record: `phases/:phaseId/resume` stores the first stop's reason as `resumedAfter`, and adds a `resumed` entry, "Resumed after: …", to its transcript where it went on. A second stop of the same phase fails it, and the run, with both stops' reasons in the stop detail. Any other failure fails at once as before: a reply that wasn't JSON twice, a phase that stopped making progress, a non-zero exit or a signal with no sleep, an out-of-memory kill, or a cancel. The engine's own stops come only with a cancel or after an answer, so a signal at that point isn't one of them.

**The phases' proxy profile.** Each phase gets its own pass (`phase-<fork id>`) with `tools: false`, so the proxy refuses the daemon's tools host to it as well as the main port. It reaches the model through the proxy's token swap, and the package registries (npm, PyPI, crates.io and rustup, Go modules) within the runner's `coding.allowedHosts` (`phaseNetwork` in `run-spec.ts`). It never reaches the git host: the GitHub entry isn't a registry, and a phase lands nothing.

**Scans.** At the start, after each Builder phase and at Done, the runner scans the workspace in a container named `chat-explorer-scan-<fork id>`, with `--network none`, the workspace read-only and only the shadow repository writable (`packages/runner/scan/workspace-scan.mjs`).

- The shadow repository, `forks/<fork>/factory/shadow.git`, has the workspace as its work tree. Its status lists the repositories in the workspace, as untracked folders, and it snapshots every file outside them. No agent's container ever mounts it.
- Each repository is read with its own git, with fsmonitor and hooks off and no external diff or text conversion. Its base is its head at the start; a repository first seen later starts past every commit a remote-tracking ref has (`git rev-list HEAD --not --remotes`), or from nothing without one. Its whole-run diff, and the index of changed files, start at `git merge-base <base> HEAD`, and its round diff at `git merge-base <reviewed head> HEAD`, so a switch of branch brings in no commit of the branch left behind. Without a merge-base, as for unrelated histories, each starts at the base or the reviewed head itself. When a range starts at a merge-base other than the base or the reviewed head, as after a reset to an older commit, the Reviewer's message names the `git log <merge-base>..<base>` that lists the commits HEAD's history left out. The scan also reads the checked-out branch, which the Reviewer's message shows, with the branch at the start when it changed; the heads alone decide whether anything moved. A removed repository is reported at its last head, and one replaced at the same path as removed plus new.
- Untracked files are found with only the ignore rules of the `.gitignore` files committed at the head, read from the head commit rather than the working tree (`untrackedFiles`). A nested `.gitignore`'s patterns are rewritten relative to the repository's root (`rootedIgnorePattern`). `.git/info/exclude`, `core.excludesFile` and any uncommitted or edited `.gitignore` are never used, since an agent can write them without committing anything.
- The scan runs sandboxed because git reads each repository's own config and attributes, which the Builder can write: a filter planted there must not run on the Mac. Its output is checked, and every head it reports must match the one the runner reads from the repository's `.git` files itself. Those heads are what the gate trusts.

The Reviewer's message, about 1k tokens, has the task, each repository's whole-run and round ranges for it to diff itself, an index of changed files with line ranges (lockfiles, builds, minified files and files `.gitattributes` marks `-diff` or `linguist-generated` by name only), the Builder's report as its claims, and from round 2 the open findings with the Builder's answers. Only the files outside any repository come as a diff, in its `/tmp`.

**Phase records.** Each phase has a record in `factory_phases` (`factory/:id/phases`, then `phases/:phaseId/end`). It keeps the state, round, model and effort (null: there is no effort setting), the start and end times, the exact message the phase was sent, and the scan it was based on: for a Reviewer the scan with its ranges and index of changed files, for a Builder the run's last scan, which keeps no index. A phase ends answered, with its parsed reply and, for a Builder, the scan after it; failed, with why and, for a container that stopped, its exit code, the end of its standard error, and whether it ran out of memory or a signal stopped it; cancelled, with the fork's reason; or interrupted, when the runner stopped. A phase still open when its run ends closes with the run's reason, and one a stopped runner left open closes as interrupted when the next runner runs it again. The scans and the end have their times on the run: each scan's `takenAt`, and `endedAt` with the end state. Runs from before these records come back with `phaseHistory` false and what their `progress` holds.

**The fork's status.** While a run is active, its fork shows `building`, with where the run is: "Builder", "Reviewer, round 2" or "Builder, round 2" for a fix. The daemon derives it when it sends the fork's run (`withFactoryRun` in `packages/backend/src/store/building-status.ts`), and sends it again as the run moves on. A fork whose own agent the owner wrote to mid-run shows `working`, with the run's phase beside it, as "working · Reviewer, round 2", as that is what a reply waits on; a fork waiting or failed keeps its own status.

**Transcripts.** While a phase works, the runner sends its text, each tool call with the summary line the conversation shows for it (`toolSummary` in `packages/shared/src/tool-summary.ts`) and each tool's result, in batches a second apart or 50 at a time (`phases/:phaseId/transcript`). A call and its result share a `stepId`. An entry over about 4 KB keeps its first 1 KB and last 3 KB, with a mark of what was left out between, since a test or build output ends with its counts and failures; a phase keeps at most 2,000 entries or 2 M characters, and is marked truncated past that.

**What the page reads.** `GET /api/forks/:id/factory-runs` lists a fork's runs, `GET /api/factory-runs/:id` gives one with its phases in order and its gate verdicts, `GET /api/factory-phases/:id/transcript?after=&limit=` pages a transcript, and `GET /api/explorations/:id/factory-runs/active` lists the chat's runs still going (building, reviewing or fixing). The chat's events carry `factory-run.updated`, `factory-phase.updated` and `factory-transcript.added`, so the page follows a run live. `POST /api/factory-runs/:id/stop` stops a run that is still the fork's active one, as `stop_factory` does. The page shows them on a coding fork's page at `?view=factory` (`FactoryView.vue`), and one run at `&run=<id>`: its states oldest first, each under a header that stays at the top while its phases scroll, with each phase's message, reply or failure, and transcript. The map loads the chat's active runs (`composables/useActiveFactoryRuns.ts`) so the board's working filter counts their forks while their own turns have ended, and loads them again when the page reconnects. The factory events go to the views showing a run and to that list of active runs (`stores/factory-events.ts`), not into the chat's state the page keeps on the device.

**Backfill for older runs.** Runs from before phase records have none. `chat-explorer factory-backfill` rebuilds them on the host from each fork's Builder and Reviewer sessions (`packages/cli/src/factory-backfill.ts`, with the database side in `packages/backend/src/store/factory-backfill.ts`):

- It reads every `.jsonl` under `runner/forks/<fork>/factory/builder-projects/` and `reviewer-projects/`, counting each event once by its `uuid`, and skips subagents' events and any line or field it doesn't know. It only reads them, and never the workspace.
- It cuts the two sessions by each run's `created_at` and `ended_at`, 10 s either side, since a fork's sessions are resumed across its runs. Each runner message opens a phase: `# Task` is Building and `# Review round` is Fixing in the Builder's session, and `# Review, round` is Reviewing in the Reviewer's. Other user messages, such as the retry after a reply that wasn't JSON, belong to the phase they follow. The round comes from the order.
- A phase ends at its last reply that the runner's parsers (`phase-output.ts`) accept. One with no such reply ends at its last event as failed with "No reply in the session file.", except a stopped run's last phase, which takes the run's stop reason and detail.
- Its transcript is rebuilt into the entries the runner reports: text, each tool call with its `toolSummary` line and `stepId`, and each result, with the same caps. Every phase and entry it writes has `backfilled` set, and no scans, which the session file doesn't keep. The run's state and stop reason stay as stored.
- The runner's log (`runner.log`) names no run, fork or phase in its lines, so the backfill doesn't read it. A failed run's reason comes from its stop detail.

It is a dry run unless given `--apply`, printing per run the phases it would write and the runs it couldn't match, with why. A run still active is listed, not written: the next runner resumes it and records its phases live, so its history isn't final yet. `--apply` first copies the database to `backups/chat-explorer-<time>-before-factory-backfill.db` with SQLite's `VACUUM INTO`, a consistent copy even while the daemon writes, then writes each run in its own transaction. A run that has phase records by then is skipped, so a second `--apply` writes nothing. It is safe while the daemon runs: the database is in WAL mode, the backfill waits on the daemon's write lock like a second writer, and it never migrates. It refuses a database that isn't at its own schema version, so start the daemon of the same version once first. A page open during the backfill shows the rebuilt phases once it reloads the run.

## The review gate

After Done, a fork that opened a pull request from a reviewed repository calls `post_review_gate(pr, repoPath)`. The daemon hands the question to the runner (`gates/claim`, `gates/:id/verdict`), which checks, on the Mac (`packages/runner/src/factory/review-gate.ts`):

1. one of the repository's remotes is the pull request's repository on the git host;
2. the repository was clean at Done;
3. the pull request's head, read from the git host, is exactly the head recorded at Done.

If all three hold, it posts a successful `agent-review` check run on that head, with the review App. Otherwise the tool gets the reason. Only the fork's newest run counts, and only once it ended Done. Each verdict, posted or refused with its reason, is kept on that run with the pull request's number and the repository's path (`gates`), so the run's page can link the pull request.

**Setting up the review App.** It's a second GitHub App, beside the one forks push with ([runner-github-credential.md](runner-github-credential.md)), and only the runner uses it.

1. Create it like the builder App, with these repository permissions only: **Checks** read and write, **Pull requests** read and write, **Metadata** read. No Contents write. Install it on this repository only.
2. Save its private key under `~/.chat-explorer/runner/secrets/`, readable by you only (`chmod 600`).
3. Add it to `~/.chat-explorer/runner/config.json`, at the top level, not under `coding.credentials`:

   ```json
   "reviewApp": { "appId": 123456, "installationId": 7890123, "file": "~/.chat-explorer/runner/secrets/review-app.pem" }
   ```

4. Restart the daemon.

Being outside `coding.credentials`, it is no credential a fork can pick: no fork setting names it, and no container spec has a place for it. Without `reviewApp`, `post_review_gate` refuses at once and says what to set up. Set the builder App's **Checks** permission to read-only, so only the review App can post the check.

## Online and offline

`runnerOnline()` in `packages/backend/src/store/runs.ts` counts the runner as **online** in either of two cases:

- it called `claim` in the last 90 s;
- it holds a lease that hasn't run out. Terminal sessions' leases don't count.

So a runner with every slot full stays online while its heartbeats keep its leases. A runner that died goes offline once its last lease runs out, within 60 s, or 90 s after its last claim, whichever is later. A runner refused with `runner_replaced` can't keep the runner online either: the check comes before `claim` counts it, and its heartbeats get 409, so its leases run out.

That decides three things:

- **The chat's status.** With no fork working, the status is `listening` while the runner is online, and `detached` otherwise. The capacity and capabilities reports have their own rule: they count only while they are under 90 s old.
- **Which forks a terminal session answers** (`answerable()` in `runs.ts`). The session is a Claude Code session in a terminal, attached to a chat with `/explore-chat`. The README's "Who answers" section has the rules from the user's side. With `runner.enabled`:
  - the session answers the chat's main fork, and the runner never does;
  - the runner answers every other fork, also while it is offline: those forks wait for it;
  - the only exception is a fork the user hands to the session (see the next point).

  With `runner.enabled: false`, the session answers every fork.
- **"Answer in the terminal."** The page gets `runnerOffline` and `terminalAttached` in the chat snapshot, next to the session status. While the runner is offline and a session is attached, a waiting fork offers **Answer in the terminal**. That calls `POST /api/forks/:id/hand-to-terminal`, which hands that one fork to the session until its next claim. The backend refuses it:
  - for the main fork;
  - for a coding fork, which needs its container;
  - while the runner is online;
  - when no session is attached;
  - when the fork has nothing to answer.

## One runner per daemon

The backend accepts runner calls only from the runner the daemon started last.

- Each time the supervisor starts a runner, it makes a new id (`runner-<12 hex digits>`). It passes the id to the runner in `CHAT_EXPLORER_RUNNER_ID`, and tells the backend through `RunStore.expectRunner`.
- The runner sends the id in `x-runner-id` on every call, and as `runnerId` in `claim`.
- The middleware on `/api/runner/*` answers any other id, or no id, with **`409 runner_replaced`**. That includes a runner from before this check existed. But such a runner doesn't know `runner_replaced`: it takes the 409 as a plain error, logs it and tries again every 5 s, so it never stops by itself. After deploying this check, find a runner like that with the `ps` line under [Logs and checks](#logs-and-checks), and kill it.
- A runner told `runner_replaced` stops. It takes no new fork, ends the engines it holds without reporting, and exits (see below).
- A daemon with `runner.enabled: false` expects no runner, and accepts calls from any.

So a runner left over from an earlier daemon can't claim forks next to the new one, overwrite its capacity reports, or keep the runner looking online, even if it never exits.

## Stopping

The runner stops in one way, `shutdownOnce` in `packages/runner/src/lifecycle.ts`, whatever asks it to:

- **SIGTERM or SIGINT**, as the daemon sends when it shuts down;
- **its daemon is gone:** the IPC channel closed. The system closes the channel when the daemon's process ends, however it ends, even by SIGKILL or a crash. The runner sets up this watch, and its signal handlers, before it starts, so they work during an image build too;
- **`runner_replaced`** from the backend.

Each one logs `Runner stopping: <reason>`. Asking again does nothing more.

```mermaid
sequenceDiagram
  participant L as launchd
  participant D as daemon
  participant R as runner
  participant C as containers
  L->>D: SIGTERM (or POST /api/shutdown)
  D->>R: SIGTERM
  R->>C: close each engine: input ends, SIGKILL after 5 s
  R->>D: release or fail each lease
  R-->>D: exits (0), or forced after 10 s (1)
  Note over D: kills the runner with SIGKILL if it's still there after 15 s
  D->>D: closes servers and database, exits
  Note over L: kills the daemon with SIGKILL 20 s after its SIGTERM
```

**The order and the time limits:**

1. The daemon's shutdown (`startBackend` in `packages/backend/src/server.ts`) first stops the runner: SIGTERM, then a wait for it to exit.
2. The runner's clean stop (`Runner.stop`):
   - It stops claiming, and closes every fork's engine. A fork it claimed while an idle one closed for it is released, not started, before the stop ends.
   - Closing ends the engine's input, so Claude Code finishes. If its process hasn't exited 5 s later, it is killed, and its container with `docker kill`.
   - Each fork's lease is then given back. A fork that was idle is released. A fork that was mid-turn is reported failed, with "The runner stopped during the answer." That counts as a failed attempt and marks the fork cut off, so the next runner resumes it.
3. **10 s:** if the clean stop hasn't finished by then, the runner forces it. `Runner.forceStop` kills every engine and its container at once and reports nothing. The runner then exits with 1. The leases run out within 60 s, and the next claim resumes each fork mid-turn as cut off.
4. **15 s:** the supervisor kills a runner that is still there with SIGKILL.
5. The daemon then closes its servers and the database, and exits.
6. **20 s:** launchd kills the daemon with SIGKILL if it hasn't exited by then. That is launchd's default `ExitTimeOut`, since the plist doesn't set one. The runner's IPC channel closes with it, so the runner stops too.

`chat-explorer` commands that replace the daemon call `POST /api/shutdown`, which runs the same shutdown, and wait 5 s for the port to free.

## Logs and checks

| File | What's in it |
|---|---|
| `~/.chat-explorer/daemon.log` | The daemon's output. `chat-explorer <version> listening on … (pid N)` marks each start. |
| `~/.chat-explorer/runner.log` | The runner's output, one timestamped line each. `Runner started with …` marks each start, followed by `Docker has … of memory: about N coding forks can build or test at once …` when Docker is too small for `maxParallel`. `Runner stopping: <reason>` marks each stop, and `the stop took over 10 s, so it is forced` a forced one. Errors from the backend show as `Runner: <message>`. |
| `~/.chat-explorer/runner/egress/logs/<fork>.log` | Each fork's allowed and refused connections. |

**When a runner outlives its daemon,** or two runners seem to run:

1. List the runners and their parents:

   ```sh
   ps -axo pid,ppid,lstart,command | grep runner/dist/main.js | grep -v grep
   ```

   There should be one, whose parent pid is the daemon's (`/api/health` shows the daemon's pid). A runner with parent pid 1 is left over.
2. Look in `runner.log` for its stop:
   - `Runner stopping` with no line after it, then `the stop took over 10 s`, means the forced stop ran.
   - A runner left over from before the IPC channel and the 10 s limit may have logged nothing.
   - `Another runner works for this daemon now.` means the backend refused it.
3. Stop it with `kill <pid>`. Use `kill -9 <pid>` if it is still there after 15 s.
4. Check for containers it left: `docker ps --filter name=chat-explorer-run-`. A fork's container is named `chat-explorer-run-<fork id>` and is removed when it stops (`--rm`). One left running with no runner holding its fork can be stopped with `docker kill <name>`. A factory phase's container is `chat-explorer-phase-<fork id>`, and a scan's `chat-explorer-scan-<fork id>`.

## What assumes the daemon and the runner share a machine

Today the backend and the runner run on one Mac, and the daemon starts the runner. Two parts of this doc depend on that, and need rework before the backend moves elsewhere:

- **The IPC channel** exists only because the runner is the daemon's child. A runner started on its own has no channel, and `onDaemonGone` then watches nothing. Such a runner would need its own service manager entry, which restarts it and stops it.
- **The expected runner id** is set by the daemon, in the backend's own process, through `RunStore.expectRunner`. A backend elsewhere has no daemon next to it, so it expects no id and accepts any runner. A backend serving several machines needs a registration call instead, per enrolled device: a runner that registers replaces the previous one of the same device, which then gets `runner_replaced`. The header, the 409 and the runner stopping on it stay as they are.

- **Online** is one answer for the whole backend: any runner's last claim, or any runner's lease. With several runners, it has to be kept per runner, and per chat for the hand-over to the terminal.

The bounded stop, the leases, and the cut-off resume don't depend on where the backend runs.
