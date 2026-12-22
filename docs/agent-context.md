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
| Reading the engine's output | `packages/runner/src/claude-stream.ts` |
| Activity lines for tool calls | `packages/shared/src/tool-summary.ts` |

## Examples, phase by phase

Each phase has the **input** (what the engine or the daemon receives) and the **output** (what comes back, and what the app does with it). The ids, texts and numbers are made up unless they say otherwise. Long values are cut with `…`. The engine's output lines are shown with only the fields the runner reads (`claude-stream.ts`); the real lines carry more.

### Phase 1: a fork is created

**Input:** the user comments on an answer, or starts a new fork, and writes:

```text
Why is the digest capped at 30 forks, and why the oldest ones?
```

**Output:** a row in `forks`, and nothing else. No engine runs yet.

```text
id:             fork_ab12cd34ef
parent_fork_id: fork_9km6ey5t20
base_message_id nam3bmmrt0
summary:        Why is the digest capped at 30 forks, and why the oldest ones?   (cut to 80 characters)
needs_summary:  1
coding:         0
```

### Phase 2: the first turn, a new session

**Step 2.1. The runner claims the fork** and has a lease with `sessionId: null`. That null is what makes it a new session.

**Step 2.2. The runner asks for the context.**

Input, `POST /api/runner/forks/fork_ab12cd34ef/context`:

```json
{ "leaseId": "lease_…", "resume": false }
```

Output, the `RunContext`:

```json
{
  "model": "sonnet",
  "coding": false,
  "network": { "hosts": [], "registries": [], "credentials": [] },
  "systemPrompt": "You are Claude, answering in Chat Explorer: a chat app where …",
  "history": "This is fork fork_ab12cd34ef of chat chat_htj2j6mjtg. Its conversation so far follows; …\nThis fork is new: give it a summary with set_fork_summary once you know its topic.\n\nThe chat's other forks, for context only (…):\n- [fork_9km6ey5t20] Main chat. Latest answer: …\n\nThe chat's notes (…):\n- Priorities [n4t61jefg2]\n  - [note_ttb1907n1f] Learn the Docker setup …\n\n<message id=\"nam3bmmrt0\" role=\"assistant\">\n…\n</message>"
}
```

The full layout of `history` is in section 2. The daemon also marks the chat as heard, so later updates start from now.

**Step 2.3. The container starts.** The runner's `docker run` is followed by Claude Code's own arguments, cut here:

```text
claude -p --input-format stream-json --output-format stream-json --verbose
  --model sonnet
  --session-id 3f9c2a7e-…            (a new uuid; a resumed session has --resume <id> here)
  --tools WebSearch,Read
  --allowedTools WebSearch Read(//Users/…/files/**) mcp__chat
  --mcp-config {"mcpServers":{"chat":{"type":"http","url":"http://host.docker.internal:4518/api/tools/mcp","headers":{"Authorization":"Bearer …"}}}}
  --strict-mcp-config --permission-prompts none
  --append-system-prompt "You are Claude, answering in Chat Explorer: …"
```

**Step 2.4. The first message goes to the engine's stdin.** This is one line. The text is the history block, then the user's message, joined with a blank line.

```json
{"type":"user","message":{"role":"user","content":"This is fork fork_ab12cd34ef of chat chat_htj2j6mjtg. Its conversation so far follows; …\n\n<message id=\"nam3bmmrt0\" role=\"assistant\">\n…\n</message>\n\nWhy is the digest capped at 30 forks, and why the oldest ones?"}}
```

**Step 2.5. The engine answers.** The lines come back on stdout, and the runner turns each into an event.

```json
{"type":"system","subtype":"init","session_id":"3f9c2a7e-…","model":"claude-sonnet-5-5"}
{"type":"assistant","parent_tool_use_id":null,"message":{"model":"claude-sonnet-5-5","content":[{"type":"tool_use","name":"mcp__chat__set_fork_summary","input":{"summary":"Why the fork digest is capped at 30"}}],"usage":{"input_tokens":2,"cache_creation_input_tokens":65495,"cache_read_input_tokens":0}}}
{"type":"assistant","parent_tool_use_id":null,"message":{"model":"claude-sonnet-5-5","content":[{"type":"text","text":"The cap is `maxDigestLines` …"}],"usage":{"input_tokens":2,"cache_creation_input_tokens":377,"cache_read_input_tokens":65495}}}
{"type":"result","result":"The cap is `maxDigestLines` …","is_error":false,"modelUsage":{"claude-sonnet-5-5":{"contextWindow":1000000}}}
```

What the runner does with them:

| Line | Event | What the app does |
|---|---|---|
| `system` / `init` | `session` | records the session id on the fork, so the next start resumes it |
| `tool_use` `mcp__chat__set_fork_summary` | `tool` | adds the activity "Using set fork summary" after the user's message |
| `usage` (first request) | `usage` | reports a context of 65,497 tokens (the three counts added), and the page shows it |
| `text` before a tool call | `text` | kept; shown as activity if a tool call follows |
| `result` | `turn-finished` | posts `result` as the fork's answer, reports the context window (1,000,000), and finishes the turn |

The summary tool call also sets the fork's summary and clears `needs_summary`.

### Phase 3: a new message

**Step 3.1. The user writes while the container is idle.**

Input: the user's message in the page, with a comment on a quoted answer:

```text
[c:15wz1ze8js]
> My earlier answers are 84% of that history.
Is this repeated every turn?
```

The runner's long poll (`POST …/input`) returns it:

```json
{
  "messages": [{ "id": "msg_…", "text": "[c:15wz1ze8js]\n> My earlier answers are 84% of that history.\nIs this repeated every turn?" }],
  "others": "Meanwhile in this chat's other forks (read one with read_fork if it matters here):\n- [fork_h652qxg32z] Compare Chat Explorer to T3 Code: 2 new messages\n\nThe user decided on your requests:\n- Request req_8tx3scnj8d, approved by the user:\n  - Message fork fork_z7rn14abb8: done (msg_x9k2…)",
  "stop": false,
  "restart": false,
  "coding": false,
  "model": "sonnet",
  "network": { "hosts": [], "registries": [], "credentials": [] }
}
```

`others` is `null` when no other fork changed and no request was decided.

**Step 3.2. The runner sends it.** It opens the turn (`startTurn`), then writes one line to stdin. The history is already cleared, so only `others` goes in front:

```json
{"type":"user","message":{"role":"user","content":"Meanwhile in this chat's other forks (…):\n- [fork_h652qxg32z] Compare Chat Explorer to T3 Code: 2 new messages\n\nThe user decided on your requests:\n- Request req_8tx3scnj8d, approved by the user:\n  - Message fork fork_z7rn14abb8: done (msg_x9k2…)\n\n[c:15wz1ze8js]\n> My earlier answers are 84% of that history.\nIs this repeated every turn?"}}
```

**Step 3.3. The user writes during a turn.** The message goes to the same stdin as soon as the long poll returns it, with the same blocks in front of the first message of the batch. The runner does not open a second turn: the turn is already open. How Claude Code treats a message that arrives mid-turn is its own behaviour, and I haven't checked it.

**Output:** as in phase 4.

### Phase 4: a turn

**Input:** the stdin line from step 3.2.

**Output:** the engine's lines, in order:

```json
{"type":"assistant","parent_tool_use_id":null,"message":{"model":"claude-sonnet-5-5","content":[{"type":"text","text":"I'll check the code first."},{"type":"tool_use","name":"Read","input":{"file_path":"/Users/…/run-context.ts"}}],"usage":{"input_tokens":2,"cache_creation_input_tokens":4039,"cache_read_input_tokens":65872}}}
{"type":"assistant","parent_tool_use_id":null,"message":{"model":"claude-sonnet-5-5","content":[{"type":"text","text":"**No.** The history is sent once per session. …"}],"usage":{"input_tokens":2,"cache_creation_input_tokens":762,"cache_read_input_tokens":69911}}}
{"type":"result","result":"**No.** The history is sent once per session. …","is_error":false,"modelUsage":{"claude-sonnet-5-5":{"contextWindow":1000000}}}
```

What the app does, in order:

1. `text` "I'll check the code first." is kept. The tool call that follows turns it into an activity of kind `text`.
2. `tool` `Read` adds an activity of kind `tool`: "Reading run-context.ts".
3. Each `usage` line reports the context again: 69,913, then 70,675.
4. The `result` is the answer. The runner posts it as a message unless it is exactly `[no reply]`.
5. The runner calls `finishTurn` with the id of the newest message it sent, so the daemon knows what is answered. The run is idle, and the 10-minute idle clock starts.

A call to the `answer` tool posts its text at once as a message of its own. It isn't shown as an activity.

**A failed turn:** if `result` has `is_error: true`, the runner fails the fork with the result text. The page shows the fork as failed, with that text.

### Phase 5: the container stops

**Idle for 10 minutes**

Input: nothing. No message arrived and no turn is open.
Output: the runner ends the engine's stdin, so Claude Code exits with code 0. If it hasn't exited after a short time, the runner kills it. The container is removed (`--rm`), the credentials folder is deleted, and the fork's run goes idle. The session file stays on the host.

**A turn with no event for 10 minutes**

Output: the run fails with the text `The answer stopped making progress.`

**Stop pressed**

Input: `{ "messages": [], "stop": true }` from the long poll, or a heartbeat reply with `stop`.
Output: the engine is killed at once. The runner adds the activity `Stopped` after the newest message and reports the stop. No answer is posted.

**Settings changed (model, coding, credentials) or a restart asked for**

Input: a message, and `input.model` (or `coding`, or the credentials) that differs from the container's.
Output: no turn is open, so the runner closes the container and the message waits. The next claim starts a new container, as in phase 6.

### Phase 6: the container resumes

**Step 6.1. The runner claims the fork.** The lease has `sessionId: "3f9c2a7e-…"`, so `resume` is true.

**Step 6.2. The runner asks for the context.**

Input:

```json
{ "leaseId": "lease_…", "resume": true }
```

Output: the system prompt only.

```json
{
  "model": "sonnet",
  "coding": false,
  "network": { "hosts": [], "registries": [], "credentials": [] },
  "systemPrompt": "You are Claude, answering in Chat Explorer: a chat app where …",
  "history": null
}
```

The daemon does not mark the chat as heard now, because a resumed session hears from now on.

**Step 6.3. The container starts again.** The arguments are those of step 2.3, with `--resume` in place of `--session-id`:

```text
claude -p … --model sonnet --resume 3f9c2a7e-… --tools WebSearch,Read … --append-system-prompt "You are Claude, answering in Chat Explorer: …"
```

**Step 6.4. The first message after the gap.** Only the update blocks and the user's text:

```json
{"type":"user","message":{"role":"user","content":"Meanwhile in this chat's other forks (…):\n- [fork_30bsvysr0y] Review PR #12: archive a fork without its children: 4 new messages\n\nWhat about switching models?"}}
```

**Output:** the same lines as in phase 4. The first request carries the whole session again, and the cache decides what it costs. From this fork's own transcript, a resume after a 16-hour gap:

```json
{"input_tokens":2,"cache_creation_input_tokens":121591,"cache_read_input_tokens":0}
```

The runner reports this as a context of 121,593 tokens. The next request in the same turn reads it back:

```json
{"input_tokens":2,"cache_creation_input_tokens":2507,"cache_read_input_tokens":121591}
```

### Phase 7: the model changes

**Step 7.1. The user changes the model** under This fork, from Sonnet to Opus.

Input: the setting is saved. Output: nothing reaches the engine, and no tokens are used. The running container keeps `--model sonnet`.

**Step 7.2. The user writes.** The long poll returns the message together with the new model:

```json
{ "messages": [{ "id": "msg_…", "text": "Please go on." }], "stop": false, "model": "opus", "coding": false, "…": "…" }
```

**Step 7.3. The runner sees the difference.** The container's model is `sonnet` and `input.model` is `opus`. No turn is open, so the runner closes the container and the message waits. If a turn were open, nothing would change until it ended.

**Step 7.4. The next claim starts a new container,** with the same session and the new model:

```text
claude -p … --model opus --resume 3f9c2a7e-… … --append-system-prompt "You are Claude, answering in Chat Explorer: …"
```

The context request is `resume: true`, so the reply is as in step 6.2 with `"model": "opus"` and `"history": null`.

**Step 7.5. The message goes to stdin.** It has the same shape as in step 6.4. The engine is not told that the model changed.

**Output:** the `init` line now names the new model, and the first request is cold for it:

```json
{"type":"system","subtype":"init","session_id":"3f9c2a7e-…","model":"claude-opus-5-5"}
{"type":"assistant","…":"…","message":{"model":"claude-opus-5-5","content":[…],"usage":{"input_tokens":2,"cache_creation_input_tokens":134000,"cache_read_input_tokens":0}}}
```

The number 134,000 stands for the session's size at that moment. It is written to the cache for the new model. Later requests read it. The page's context figure now comes from the new model's results.

### Phase 8: the session is not resumed

**Input:** a fork whose session id is not known. The lease has `sessionId: null`.
**Output:** a new session, as in phase 2, with the full history block, the digest and the notes index again.
