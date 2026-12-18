# The daemon and the runner

How the two processes work together: who starts whom, what they say to each other, when the backend counts the runner as online, how they stop, and what to check when something goes wrong. The README covers setting the runner up and its config file.

- **The daemon** (`packages/cli/src/daemon/main.ts`) runs the backend: the database, the API, the web UI and the tools listener. launchd starts it at login (`~/Library/LaunchAgents/local.chat-explorer.daemon.plist`).
- **The runner** (`packages/runner/src/main.ts`) is a second Node process, the daemon's child. It claims forks that need an answer and runs each one's engine in a container. It talks to the backend only over HTTP, never through the database, so a backend elsewhere could use it later.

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
| `forks/:id/heartbeat` | every 20 s per fork it holds | Extends the fork's lease by 60 s. The answer says whether you pressed Stop. |
| `forks/:id/input` | in a loop per fork, a long poll of up to 30 s | New messages, a stop, a restart, and changed fork settings. |
| `forks/:id/context`, `turn/start`, `turn/finish`, `answer`, `activity`, `session`, `usage`, `waiting`, `waiting-memory` | as the engine works | The fork's history, and what the engine does. |
| `forks/:id/release`, `stopped`, `fail` | when a fork's container goes, or a claimed fork can't start | Gives the lease back: idle or not started, stopped by you, or failed. |
| `capacity` | every 15 s | Docker memory free for coding forks, for the page. |
| `capabilities` | every 30 s | What the runner's config allows, for the fork settings. |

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
4. Check for containers it left: `docker ps --filter name=chat-explorer-run-`. A fork's container is named `chat-explorer-run-<fork id>` and is removed when it stops (`--rm`). One left running with no runner holding its fork can be stopped with `docker kill <name>`.

## What assumes the daemon and the runner share a machine

Today the backend and the runner run on one Mac, and the daemon starts the runner. Two parts of this doc depend on that, and need rework before the backend moves elsewhere:

- **The IPC channel** exists only because the runner is the daemon's child. A runner started on its own has no channel, and `onDaemonGone` then watches nothing. Such a runner would need its own service manager entry, which restarts it and stops it.
- **The expected runner id** is set by the daemon, in the backend's own process, through `RunStore.expectRunner`. A backend elsewhere has no daemon next to it, so it expects no id and accepts any runner. A backend serving several machines needs a registration call instead, per enrolled device: a runner that registers replaces the previous one of the same device, which then gets `runner_replaced`. The header, the 409 and the runner stopping on it stay as they are.

- **Online** is one answer for the whole backend: any runner's last claim, or any runner's lease. With several runners, it has to be kept per runner, and per chat for the hand-over to the terminal.

The bounded stop, the leases, and the cut-off resume don't depend on where the backend runs.
