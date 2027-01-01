# Engines and their sessions

An **engine** is the agent harness that answers a fork: Claude Code today. The runner talks to it only through the engine adapter (`packages/runner/src/engine.ts`), so a second harness is a second adapter, not a redesign. This doc covers what the adapter does with a fork's **saved sessions**, which splits rely on: what a split does with them is in [forks.md](forks.md#splits). How the runner claims forks and talks to the daemon is in [runner.md](runner.md).

## The adapter

| Part | What it does |
|---|---|
| `Engine.start(spec)` | Starts one live engine process for a fork: a new session (`sessionId`, `resume: false`), the session resumed (`resume: true`), or the session resumed **cut after an entry** into a new session (`cutAtEntryId`). |
| `Engine.complete(prompt)` | One answer without tools or a session: note topics, the Brief writer. |
| `Engine.sessions.lastEntryId(forkId, sessionId, answer)` | The id of the session's newest answer entry, if it ends the turn's last answer as the stream showed it (`answer`). Read after each turn: it is where a later run can cut the session. |
| `Engine.sessions.copy(fromForkId, toForkId, sessionId)` | Gives another fork the session under the **same id**. Does nothing when the fork has it already. |

`Engine.sessions` is optional: an engine without it records no entries, and a copy or a cut asked of it falls back to a new session (see [When an operation fails](#when-an-operation-fails)).

The Claude Code adapter is `claude-engine.ts`, with its session files in `claude-sessions.ts` and the image check in `claude-session-check.ts`.

## Where Claude Code keeps a session

- **One file per session:** `<projects>/<folder>/<session id>.jsonl`, one JSON line per entry. Each fork has its own projects folder, `~/.chat-explorer/runner/forks/<fork id>/claude-projects/`, mounted into its container as `~/.claude/projects`. The runner's folder stays outside any workspace, so the agent can't reach it.
- **The folder name doesn't matter.** Claude Code names it after the working directory, but `--resume <id>` looks in every folder there, so a session resumes from any working directory.
- **Symlinks don't count.** `--resume` ignores a session file or folder behind a symlink, so a session given to another fork is a real copy.
- **Entries form a chain.** Conversation entries (`user`, `assistant`, `system`, `attachment`) carry a `uuid` and their parent's. Other lines are bookkeeping, and a subagent's entries are marked `isSidechain`.

## The three operations

### 1. Recording where a turn ended

After each turn, the runner reads the session file for the uuid of its newest **answer** entry (`lastEntryId`): the newest `assistant` line outside a subagent. It reads the file's last 256 KB first, and more only when that holds no answer. The stream isn't used for this: an answer of several blocks streams ids derived from the entry's, and the cut refuses those.

A turn ends with an answer, so this is the turn's end even when the file already holds what came after it: a message sent meanwhile is written as a `user` entry, with its context, once the engine takes it.

**The entry is checked against the stream.** The file is written apart from the stream and reaches the runner through the container's mount, so right after the turn's `result` line it may not hold the turn's end yet. Each top-level `assistant` stream line is one block of an answer and carries the answer's `message.id`, and the engine writes each block as an entry of its own with the same `message.id`. The runner counts the blocks of the turn's last answer (`answer-part` events), and `lastEntryId` takes the newest answer entry only if it has that `message.id` and the file holds at least that many of its blocks. Otherwise the runner looks again, five times over about a second (`sessionEntryWaitMs`), and then records nothing: a cut at that message falls back to a new session, rather than quietly dropping the turn's answer.

The runner sends it with the end of the turn (`turn/finish`, `sessionEntry: { sessionId, entryId }`). The daemon keeps it in `message_session_entries`, on **the message that ended the turn**: the answer the turn posted last, or, for a turn that posted nothing, the newest user message it answered. The session id is kept with it, since a fork's history can span several sessions, for example after an engine switch. `RunStore.sessionEntry(messageId)` reads it back.

- **The Brief ask's turn records nothing.** A cut at the turn before it leaves the ask out of the cut session.
- **A turn the engine follows at once records nothing either:** when messages were sent during the turn (`turn/finish` with `more`), the engine goes straight on to them, and its file may already hold the next turn's answer when it is read. A cut there falls back to a new session.
- **Messages from before** this was built, and turns the terminal answered, have no entry.
- **A split moves messages with their entries**, so the new half's messages still name the session it copied.

### 2. Copying a session to another fork

`RunStore.copySessionFrom(forkId, fromForkId, sessionId)` gives the fork that session id and stores the source in `fork_runs.session_copy_from`. The source must be another fork of the same chat, and the fork's own engine must not hold a lease: it would report its own session over the copy. A cut asked before is dropped, as it was of the session the copy replaces. The fork's next lease carries it as `sessionCopyFrom`. Before the engine starts, the runner copies the file into the fork's projects folder, under the same folder name and id, then reports the session (`session`), which clears the column.

The fork's projects folder is its agent's `~/.claude/projects`, which the agent can write, so the copy goes only into real folders, and creates its file new (`COPYFILE_EXCL`): a link there fails the copy rather than take it elsewhere.

**One writer at a time:** a fork waiting for a copy isn't claimable while the source fork's engine holds a lease, so the file can't change while it is copied.

### 3. Cutting a session at an entry

With the CLI, a cut is part of a run with a prompt:

```sh
claude -p --resume <session id> --fork-session --resume-session-at=<entry id> …
```

- `--fork-session` writes a **new session** with a new id. The original file is not changed.
- `--resume-session-at` keeps the entries up to and including that one. The kept entries keep their uuids, so ids recorded before the cut still work on the cut session.
- The `=` form keeps an entry id from being read as an option of its own.
- The flag is hidden from `--help`. The Agent SDK documents the same feature as `resumeSessionAt` with `forkSession`.

`RunStore.cutSessionAt(forkId, messageId)` cuts where the turn that ended at that message ended. It stores that turn's entry in `fork_runs.cut_at_entry_id`, and refuses:

- a message of another fork;
- a message no turn of the fork's engine ended at;
- an entry of an earlier session of the fork, such as one from before an engine switch;
- while the fork's engine holds a lease: a running engine would go on with the whole session, so its container must go first. The fork's next lease carries it as `cutAtEntryId`, and the run starts with the cut. Its first message is the run's prompt: the user's message, or the Brief ask. The runner records the new session id from the run's first line (`system/init`), as for any session, and that clears the column.

## When an operation fails

The fork then starts a **new session**, built from its Brief and messages by the context builder ([agent-context.md](agent-context.md)), instead of failing:

- **The copy fails**, or the engine can't copy: the runner gives the lease back through `session-unusable`, before the engine starts.
- **The cut fails before the cut session starts**, for example an entry the session doesn't have ("No message found with message.uuid of: …"), or a version without the flag: the run's first output is an error, the runner gives the lease back through `session-unusable`, and the messages sent are answered again.

`session-unusable` (`RunStore.dropSession`) clears the fork's session id, the copy and the cut, and gives the lease back **without counting a failed attempt**. It logs `Fork <id> starts a new session: <reason>` to `daemon.log`.

## The image check

`checkSessionOperations(image)` runs the three operations on a made-up session in the image, with no network and no token. Claude Code finds and writes a session before it asks the model, so no login is needed:

1. two turns are written to a session file, and the first turn's last entry is read the way the runner reads it;
2. the session is copied to a second projects folder and resumed there;
3. it is cut at the recorded entry, and the cut file must end there;
4. the cut session is resumed.

It runs:

- **in the runner**, at start and whenever a new image is ready. The result goes to the backend as `sessionOperations` in the runner's capabilities. A split checks it, and falls back to a new session without a cut when it's false ([forks.md](forks.md#in-the-transaction)). A failure is also logged to `runner.log`: `Sessions can't be copied or cut with <image>: <reason>`;
- **as a container check**, `packages/runner/test/session-operations.test.ts`, in `pnpm --filter @chat-explorer/runner test:docker`, so a Claude Code version that drops the flag shows before a deploy.

## Other harnesses

From the research in fork_mxpcxzrqw5, December 2026. Each one would get the same two operations, copy and cut, in its own adapter.

| Harness | Where a session is | Copy under the same id | Cut at an entry | Self-contained cut | Source |
|---|---|---|---|---|---|
| Claude Code 2.1.332 | one JSONL file per session | copy the file (real file: symlinks are ignored) | `--fork-session --resume-session-at=<entry>`, in a run | yes | tested |
| OpenCode 1.19.6 | one SQLite database; `OPENCODE_DB` sets one per fork | `export` / `import` | `POST /session/:id/fork {messageID}` | yes | copy tested, cut read |
| omp 19.6.1 | JSONL plus an artifacts folder; images in a shared blob store | move the JSONL and its artifacts folder | RPC `fork {entryId}` | yes | read |
| Codex 0.177.4 | JSONL rollout files and a SQLite index | one file for a thread Codex didn't fork | `thread/fork` with a turn id | no: it points into its parent's file | read |
| agy 1.5.31 | one SQLite file per conversation | copy the `.db` | ACP `session/fork` with `messageId: "step-<n>"` | yes | tested |

**Constraints:**

- **One writer per session.** In every harness tested, two processes on one session both write to it, and none refuses: the session branches or interleaves without an error. No operation runs while the fork's engine runs.
- **Never mount a harness's config folder.** It holds hooks and plugins, which would run on the host. Mount only the session folder or file.
- **SQLite stores** (OpenCode, agy) use WAL, which doesn't work across the container VM's boundary: never open one in the container and on the host at once.
- **agy** stores absolute paths into its `brain/` folder, so artifacts of older steps need that folder at the same path.
- **A Codex cut travels with its parent's file.**
