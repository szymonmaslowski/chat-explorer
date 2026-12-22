# What a fork's engine is told, and when

A temporary version of this page. It records what the code does at commit `1746671`, so the documentation fork can fold it into its structure and so changes to the context can be judged against it. When the code changes, change this page in the same pull request.

"Engine" means the Claude Code process in a fork's container. "Session" is Claude Code's own conversation, kept in a file on the host (`~/.chat-explorer/runner/forks/<fork id>/claude-projects`), so it outlives the container.

## The short version

- **The conversation history is sent once per session,** with the fork's first message. It is the biggest part of a new session's size: about three quarters of the first request in a measured fork of a long chat.
- **The system prompt is sent on every container start.** The runner passes it as `--append-system-prompt`, new session or resumed.
- **The digest of the other forks and the notes index are sent once per session,** inside that first message. After that the engine only hears *changes*: one short block before each new message.
- **Nothing is re-sent each turn.** Within a session, Claude Code already holds the conversation.

## 1. A fork is created

Creating a fork copies no context. The new fork has a parent, a base message and a one-line summary cut from its first message (`summaryFrom`, 80 characters). It is marked `needs_summary`.

## 2. The first turn: a new session

The runner claims the fork and asks the daemon for its context (`POST /api/runner/forks/:id/context`, `buildRunContext` in `packages/backend/src/store/run-context.ts`). With no session yet, it starts Claude Code with `--session-id <new uuid>`.

**System prompt** (`--append-system-prompt`), built from:

- `systemPrompt`: how comments and tags look, how to answer, the tools. For every fork.
- `coordinationPrompt`: only for a main fork with Coordination on.
- `codingPrompt` (`packages/runner/src/claude-engine.ts`): only for a coding fork. The workspace path, the network rules, the commit and rebase rules, the credentials the fork was given, and the allowed hosts *at the start of the session*.

Claude Code adds its own base prompt and the definitions of the tools it was given: `WebSearch` and `Read` for a chat fork, plus `Bash`, `Edit`, `Write`, `Glob`, `Grep` and `TodoWrite` for a coding fork, and the app's own tools over MCP.

**The first message** is the history block put before the user's message, in this order:

1. An intro: the fork and chat ids, and how many earlier messages were left out.
2. "This fork is new: give it a summary" when the fork has no answer yet or is marked `needs_summary`.
3. "This chat has no title yet" when the chat has none.
4. **The digest of the other forks.** One line per fork: id, summary, and an excerpt (300 characters) of its latest answer. Archived forks are left out. At most 30 lines, in creation order, so with more than 30 forks it is the *newest* that fall off ("and N more, see list_forks"). It is left out for a fork whose awareness is *separate* ("hears other forks" off).
5. **The notes index.** Group names and note topics, at most 60 notes ("and N more, see list_notes").
6. **The messages.** The newest messages of the fork's path, oldest first, as `<message id role>` blocks, until their text reaches `historyBudget` (120,000 characters). A fork's path includes its parent's messages, so a fork of a long chat starts with up to that much. What doesn't fit is a pointer to `read_fork`.
7. **Request records.** Each request the fork made and how it was decided, shown after the message it was asked under. These are not counted in the budget. They are marked as reported, so a later turn doesn't repeat them.

Then the daemon marks the chat as heard: the engine's idea of "what happened elsewhere" starts from here.

## 3. A new message

When messages are waiting, the runner sends them with `inputLoop`. The user's text goes as it is, with comments in their tag format. Before the *first* message of the batch the runner puts:

- the history block, only if it still holds one: the first message of a session. Then it is cleared;
- "Meanwhile in this chat's other forks": the forks with new messages since the engine last heard, one line each with a count, at most 10. Not for a separate fork, and nothing when nothing changed;
- the outcomes of the fork's own requests that were decided since (`takeOutcomes`).

A message that arrives *during* a turn goes into the running engine at once, with the same blocks in front of the first one.

## 4. A turn

The engine works and calls tools. The text it writes before a tool call is shown as activity, the text after the last one is the answer. The answer is posted when the turn ends, unless it is exactly `[no reply]`. The `answer` tool posts a message early. Each turn's usage is reported, which is where the context figure in the page comes from.

What the engine reads through tools (`read_fork`, `read_notes`, files) adds to the session and stays in it.

## 5. The container stops

- **Idle for 10 minutes** with no open turn: the runner closes the container (`idleCloseMs`).
- **A turn with no event for 10 minutes** fails as stuck (`stuckMs`).
- **Settings changed** (coding, model, credentials): the container lets go between turns, and the next message starts a new one.
- **Restart requested:** the same, after the turn.
- **Stop:** the engine is killed at once, with no answer.
- **The host restarts or the daemon stops:** the container goes with it.

A changed *host list* needs no new container: the runner gives it to the proxy at once.

## 6. The container resumes

The next message claims the fork again and starts a new container with `--resume <session id>`. The session file is mounted from the host, so the engine has the whole earlier conversation. The runner asks for the context with `resume: true`, and gets only the system prompt: **no history, no digest, no notes index.** The system prompt is built again, so a coding fork's allowed hosts and credentials are those at *this* start, and any change to `systemPrompt` since reaches the engine here.

What the engine missed while the container was off arrives as in section 3: the changed-forks block and the request outcomes before the next message.

## 7. The model changes

The model is the fork's own (`forks.model`), or else the chat's (`forkModel` in `packages/backend/src/store/store.ts`). The runner offers `sonnet` and `opus` (`packages/shared/src/models.ts`). Claude Code gets it as `--model` when a container starts, so a running container keeps the model it started with.

- **While a turn is open,** nothing changes: the turn finishes on the old model.
- **Between turns,** the runner sees that the model differs from the container's (`containerChanged` in `inputLoop`) and lets the container go when the next message arrives. A new container starts for that message with the new `--model`.
- **The session is kept.** The new container resumes the same session, as in section 6: the system prompt is built again, with no history, digest or notes index. The engine's conversation stays as it was, including the answers of the old model.
- **The first request after the switch is a full one.** The new model has not seen the session's prefix, so it is read in full, not from the cache the old model built. This costs time and tokens for that one request, not extra context.
- **The context window can differ,** so the figure in the page is taken from the new model's first result (`contextWindow`).

The same path covers a change of the coding switch or the credentials.

## 8. When the session is not resumed

A fork whose session id is unknown starts a new session, with the full context again. I found no code that clears the id once recorded. Whether a long session is compacted by Claude Code itself is not handled by the app, and I haven't checked it.

## Where each part lives

| Part | Code |
|---|---|
| System prompt, digest, notes index, history | `packages/backend/src/store/run-context.ts` |
| The changed-forks block | `othersUpdate` in `packages/backend/src/store/runs.ts` |
| Request records and outcomes | `historyRecords` and `takeOutcomes` in `packages/backend/src/store/requests.ts` |
| Coding-fork prompt, container flags, `--resume` | `packages/runner/src/claude-engine.ts` |
| Sending, idle close, restarts | `packages/runner/src/runner.ts` |
