# What a fork's engine is told, and when

What the code sends a fork's engine, and when. When the code changes, change this page in the same pull request. The Brief itself, how a reply writes it and when the fork is asked for it, is described with the Brief.

"Engine" means the Claude Code process in a fork's container. "Session" is Claude Code's own conversation, kept in a file on the host (`~/.chat-explorer/runner/forks/<fork id>/claude-projects`), so it outlives the container.

## The short version

- **The conversation is sent once per session,** with the fork's first message: a Brief in place of the older messages, then the newest messages, at most 30,000 characters of them (section 2a). Before the Brief took that place, the parent's copied messages were about three quarters of the first request in a measured fork of a long chat.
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

1. An intro: the fork and chat ids, the fork's notices, once, such as what a split changed for it, and how many earlier messages the Brief sums up or were left out.
2. "This fork is new: give it a summary" when the fork has no answer yet or is marked `needs_summary`.
3. "This fork has no Brief of its own yet: end your first reply with a `<brief>` block" when the fork has none. A child that has just read its parent's Brief would otherwise answer with the unchanged marker, which does nothing on a fork with no Brief.
4. "This chat has no title yet" when the chat has none.
5. **The digest of the other forks.** One line per fork: id, summary, and an excerpt (300 characters) of its latest answer. Archived forks are left out. At most 30 lines, in creation order, so with more than 30 forks it is the *newest* that fall off ("and N more, see list_forks"). It is left out for a fork whose awareness is *separate* ("hears other forks" off).
6. **The notes index.** Group names and note topics, at most 60 notes ("and N more, see list_notes").
7. **A Brief,** when there is one to start from: the fork's own, or its parent's as of the branch point. Section 2a says which.
8. **The messages,** under labels, as `<message id role>` blocks, oldest first, within `historyBudget` (30,000 characters). Section 2a says which ones. What doesn't fit is a pointer to `read_fork`.
9. **Request records.** Each request the fork made and how it was decided, shown after the message it was asked under. These are not counted in the budget. They are marked as reported, so a later turn doesn't repeat them.

Then the daemon marks the chat as heard: the engine's idea of "what happened elsewhere" starts from here.

## 2a. Where a new session starts from

`buildRunContext` (`run-context.ts`) builds the conversation part of a new session in one of three ways. Each new session logs one line with the way it took and its size: `New session of fork <id>: <rule>, <shown> of <all> messages, <n> characters.`

**A child's first session: the parent's Brief as of the branch point.** The context route asks `StartingBriefs.asOf(parent, branch point)` (`starting-brief.ts`), then the child gets:

1. the parent's Brief, under "The parent fork's Brief, as of the point this fork branched from", in a `<parent-brief>` block;
2. the parent's messages after that Brief's cover, up to the branch point, under "The parent's messages after that Brief, up to where this fork started". When the Brief covers the branch point, that's just the last exchange, under "The parent's last exchange before this fork started";
3. the child's own messages, under "This fork's own messages".

The last exchange, the user's message and the answer the child branched from, is always sent word for word, even when the Brief covers it, so the agent sees the reply it continues from. *Why:* a Brief of at most 3,000 characters stands in for up to 120,000 characters of copied messages, which every later request read again from the cache, and every resume after the cache expired read at full price.

The parent's Brief can be used only when its **cover is on the child's path, at or before the branch point**. A Brief with no cover, or one whose cover is after the branch point or no longer on the path, would tell the child about conversation it never had. `asOf` finds it this way:

| Case | Rule | What the child starts from |
|---|---|---|
| The Brief covers the branch point | `covered` | the Brief and the last exchange |
| The branch point is the parent's newest message, the Brief is behind, and the parent's session is warm and idle | `asked` | the parent is asked for its Brief first (the on-demand ask, `askForBrief`), and the child waits up to 60 seconds for it, with the step "Waiting for the parent fork's Brief" on its page |
| The Brief ends before the branch point, and the parent can't be asked cheaply | `with-gap` | the Brief and the messages after its cover |
| The Brief is after the branch point, but an earlier child of the same point started from one | `remembered` | that Brief |
| The branch point is older than the Brief's cover, or the parent has no Brief | `written` | a Brief the writer writes as of the branch point |
| The writer failed | `history` | the parent's newest messages, within the budget |

- **Warm or cold.** A session is warm while its last request is younger than the provider's cache lifetime. The runner reads the lifetime from each request's usage (`ephemeral_1h_input_tokens` or `ephemeral_5m_input_tokens` in Claude Code's stream) and the daemon keeps it with the time of the request (`sessionWarm` in `runs.ts`). An engine that doesn't report one counts as 5 minutes, and after a daemon restart every session counts as cold. *Why:* a warm ask reads the parent's session from the cache, about a tenth of a cold read; a cold ask would read all of it at full price, while the gap is a few messages. A wrong guess changes the cost, never what the child gets.
- **The wait.** The ask counts as running from the request until the end of the parent's turn that answers it, so the parent looking idle before that turn starts doesn't end the wait. An ask the runner hasn't taken when the 60 seconds run out is withdrawn: asked later, the parent's cache may have run out, and nobody waits for it. Every child waiting on the search gets the step, also one that joins a search already waiting. A runner that drops its request stops waiting; the search goes on for any other child of the same point, and once none is left the untaken ask is withdrawn at once.
- **Only the newest message is asked about.** A parent asked about an older point would write a Brief that also covers what came after it.
- **Remembered by branch point.** What `asOf` finds for a point is kept in memory, so the children of one point start alike, and a search still waiting for an ask is shared. It's used only while the child has no Brief of its own, and lost with a daemon restart, after which it's found again by the same rules.
- **The writer** (`brief-writer.ts`) writes a Brief as of the branch point when the parent's own Brief can't be used: it's after the point, or there is none. It's used even when the parent is warm, because the parent's session knows what came after the point.
  - **Where it runs.** The daemon can't call a model, so the context reply carries `writeBrief` (the point, the prompt and the model) instead of a history. The child's runner gets it written with `engine.complete` in a short-lived container, sends it back (`POST …/written-brief`), and asks for the context again. The child's page shows the step "Writing the parent fork's Brief".
  - **What it reads.** The parent's messages up to the point, at most the last 20, each cut at 6,000 characters, the oldest dropped until they're at most 30,000 characters together. It never gets the parent's current Brief, which may describe conversation after the point. *Why these numbers:* a test on one long conversation got 81 to 82% of the facts with no wrong statements, at about 12k input tokens. They're tuned later from the log.
  - **What it's asked.** The Brief's form (`briefForm`) and the user's Brief rules, read through `briefRulesOf`, the same text the agents get, so a written Brief reads like one the agent wrote. The messages come in one `<messages>` block, framed as material to summarise and not instructions to follow, with any `</message>` inside a message's text escaped, so a pasted prompt can't end its block early. The task is repeated after them.
  - **What's kept of the reply.** Only what its `<brief>` block holds, so a lead-in such as "Here is the Brief:" is never stored. A reply with no block, or one that is empty or over 3,000 characters, counts as a failure.
  - **Model:** Sonnet (`briefWriterModel`). *Why:* the cheaper model's hidden thinking made its output swing from 600 to 6,000 tokens a call in the test.
  - **One write per branch point.** The first child's runner writes it; another child of the same point waits for that, with the waiting step, for up to 2 minutes. A failed write isn't tried again for 10 minutes, and those children start from `history`.
  - **Kept.** The written Brief is remembered for the branch point. A parent that has no Brief gets it too, with its cover at the branch point, so later children of that point or after it use it as the parent's own. That write is conditional (`keepWrittenBrief`): it's kept only if the parent still has no Brief, so a Brief the agent wrote meanwhile always wins.

**A fork's own new session: its own Brief.** A fork that has a Brief and starts a new session anyway, as after a lost session file or a change of engine, gets its own Brief in a `<fork-brief>` block, its first message, the last exchange the Brief covers, and the messages after it.

**No Brief at all: the newest messages.** The messages of the fork's path, newest first, within the budget.

**The budget.** Whatever the way, the messages shown are at most `historyBudget` characters, newest first. Three are always kept: the last exchange at the branch point or the Brief's cover, the fork's first own message, because it states the fork's task, and the newest message.

A split also decides how both of its forks go on: the new fork resumes a copy of the session, and the fork it took messages from a cut one, or a new session from its own Brief. [forks.md](forks.md#splits) covers it.

## 3. A new message

When messages are waiting, the runner sends them with `inputLoop`. The user's text goes as it is, with comments in their tag format. Before the *first* message of the batch the runner puts:

- the history block, only if it still holds one: the first message of a session. Then it is cleared;
- the fork's notices, such as what a split changed for it, once (`takeNotices`). A new session gets them in its history block's intro instead;
- "Meanwhile in this chat's other forks": the forks with new messages since the engine last heard, one line each with a count, at most 10. Not for a separate fork, and nothing when nothing changed;
- the outcomes of the fork's own requests that were decided since (`takeOutcomes`).

A message that arrives *during* a turn goes into the running engine at once, with the same blocks in front of the first one.

## 4. A turn

The engine works and calls tools. The text it writes before a tool call is shown as activity, the text after the last one is the answer. The answer is posted when the turn ends, unless it is exactly `[no reply]`. The `add_part` tool sends a part of the answer early. Each request's usage is reported, which is where the context figure in the page comes from, together with the lifetime of the cache it wrote, which says how long the session stays warm (section 2a).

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

A fork whose session id is unknown starts a new session, with a new context. A fork with a Brief starts from its own Brief (section 2a). The id is cleared when a copied or cut session can't be used (`dropSession`), and when a split can't cut the session of the fork it took messages from ([forks.md](forks.md#splits)), which must not go on remembering them. Whether a long session is compacted by Claude Code itself is not handled by the app, and I haven't checked it.

## Where each part lives

| Part | Code |
|---|---|
| System prompt, digest, notes index, history | `packages/backend/src/store/run-context.ts` |
| A parent's Brief as of a branch point | `packages/backend/src/store/starting-brief.ts` |
| The writer's prompt and reply | `packages/backend/src/store/brief-writer.ts` |
| Whether a session is warm | `sessionWarm` in `packages/backend/src/store/runs.ts`, from the usage read in `packages/runner/src/claude-stream.ts` |
| The changed-forks block | `othersUpdate` in `packages/backend/src/store/runs.ts` |
| Request records and outcomes | `historyRecords` and `takeOutcomes` in `packages/backend/src/store/requests.ts` |
| Coding-fork prompt, container flags, `--resume` | `packages/runner/src/claude-engine.ts` |
| Sending, idle close, restarts | `packages/runner/src/runner.ts` |
| Reading the engine's output | `packages/runner/src/claude-stream.ts` |
| Activity lines for tool calls | `packages/shared/src/tool-summary.ts` |

## Examples, phase by phase

Each phase is a numbered list of steps. A step says who does something, what is written to the database, or what is sent to the engine, and it ends with an example. The **input** is what the step receives, and the **output** is what it produces.

The ids, texts and numbers in the examples are made up unless the text says they are real. Long values are cut with `…`. The engine's output lines are shown with only the fields the runner reads (`claude-stream.ts`); the real lines carry more.

Three words that the steps use:

- **The daemon** is the app's server. It owns the database and builds the context.
- **The runner** is the part that starts and watches the Claude Code containers. It talks to the daemon over HTTP.
- **A lease** is a claim that one runner holds on one fork for a limited time. It stops two runners from answering the same fork. It lasts 60 seconds (`leaseMs` in `runs.ts`) and the runner renews it with a heartbeat every 20 seconds. If a runner dies, its lease runs out and another claim can take the fork.

### Phase 1: a fork is created

**Step 1.1. The user writes the fork's first message,** for example by commenting on an answer, or by choosing "New fork" and typing:

```text
Why is the digest capped at 30 forks, and why the oldest ones?
```

*Input:* that text, from the page.

*Output:* the daemon writes it to the database. Nothing runs in a container yet. The message may first wait in the queue of submissions (`submissions`, status `queued`), where the reader can still cancel it, until the daemon delivers it.

**Step 1.2. The daemon writes the new fork to the `forks` table,** and the message to the `messages` table. These are the rows, in the words of the columns:

```text
forks
  id:               fork_ab12cd34ef
  exploration_id:   chat_htj2j6mjtg                  (the chat it belongs to)
  parent_fork_id:   fork_9km6ey5t20                  (the fork it was started from)
  base_message_id:  nam3bmmrt0                       (the message it branched from)
  tip_message_id:   (the id of the new message below)
  summary:          Why is the digest capped at 30 forks, and why the oldest ones?
                    (the first 80 characters of the message; the model replaces it later)
  needs_summary:    1                                (the first turn must write a proper summary)
  coding:           0
  model:            NULL                             (NULL means: use the chat's model)

messages
  id:        msg_5fk2…
  fork_id:   fork_ab12cd34ef
  role:      user
  content:   Why is the digest capped at 30 forks, and why the oldest ones?
  source:    live
```

The `forks` table has more columns, such as `awareness`, `registries` and `credentials`; the example lists only the ones that matter here.

**Step 1.3. No row exists yet in `fork_runs`.** That table holds the state of the engine for a fork: its lease, its Claude Code session id, its status and its context size. The daemon creates the row the first time a runner claims the fork, in phase 2. Until then, the fork has never been run, and no session exists for it.

### Phase 2: the first turn, with a new session

**Step 2.1. The runner claims the fork.**

*Input:* the runner calls the daemon (`POST /api/runner/claim`) and waits up to 30 seconds for an answer. The daemon looks for forks that have a user message with no answer after it, and no lease that is still valid. Our new fork qualifies.

*Output:* the daemon creates the fork's `fork_runs` row and writes the lease to it. Then it returns the lease to the runner:

```text
fork_runs (after the claim)
  fork_id:           fork_ab12cd34ef
  lease_id:          lease_7hq…
  runner_id:         runner_…
  lease_expires_at:  60 seconds from now
  status:            working
  session_id:        NULL                  (no Claude Code session has been recorded for this fork)
```

```json
{
  "forkId": "fork_ab12cd34ef",
  "explorationId": "chat_htj2j6mjtg",
  "leaseId": "lease_7hq…",
  "sessionId": null,
  "toolsToken": "…"
}
```

The lease carries `sessionId` from `fork_runs.session_id`. Here it is `null`, which tells the runner that this fork has no Claude Code session yet. The runner then makes a new session id itself (a random uuid) and starts a new session. For a fork that has run before, `sessionId` holds the id of its session, and the runner resumes that session instead (phase 6). The `toolsToken` is a secret that lets the container call the app's tools for this fork only.

**Step 2.2. The runner asks the daemon for the context.**

*Input:* the runner calls `POST /api/runner/forks/fork_ab12cd34ef/context` with `resume` set to false, because the lease had no session id:

```json
{ "leaseId": "lease_7hq…", "resume": false }
```

*Output:* the daemon builds the context in `buildRunContext` and returns it. It holds the model, the coding switch, the allowed hosts, the system prompt, and the history block. The layout of the history block is described in section 2. The example is a fork whose parent had no Brief; with one, a `<parent-brief>` block and the last exchange take the place of the parent's messages (section 2a).

```json
{
  "model": "sonnet",
  "coding": false,
  "network": { "hosts": [], "registries": [], "credentials": [] },
  "systemPrompt": "You are Claude, answering in Chat Explorer: a chat app where …",
  "history": "This is fork fork_ab12cd34ef of chat chat_htj2j6mjtg. Its conversation so far follows; …\nThis fork is new: give it a summary with set_fork_summary once you know its topic.\n\nThe chat's other forks, for context only (…):\n- [fork_9km6ey5t20] Main chat. Latest answer: …\n\nThe chat's notes (…):\n- Priorities [n4t61jefg2]\n  - [note_ttb1907n1f] Learn the Docker setup …\n\n<message id=\"nam3bmmrt0\" role=\"assistant\">\n…\n</message>"
}
```

The daemon also writes down that this chat's earlier messages count as heard (`others_seen_rowid` in `fork_runs`). That is how it later knows which forks changed since the engine last heard.

**Step 2.3. The runner starts the container.** The runner checks the context, then runs `docker run` with a fixed template, and Claude Code inside it. For a coding fork it first waits for enough free memory and disk. These are the arguments Claude Code gets, cut here:

```text
claude -p --input-format stream-json --output-format stream-json --verbose
  --model sonnet
  --session-id 3f9c2a7e-…            (the new uuid; a resumed session has --resume <id> here instead)
  --tools WebSearch,Read
  --allowedTools WebSearch Read(//Users/…/files/**) mcp__chat
  --mcp-config {"mcpServers":{"chat":{"type":"http","url":"http://host.docker.internal:4518/api/tools/mcp","headers":{"Authorization":"Bearer …"}}}}
  --strict-mcp-config --permission-prompts none
  --append-system-prompt "You are Claude, answering in Chat Explorer: …"
```

The system prompt goes in through `--append-system-prompt`. Claude Code adds its own base prompt and the definitions of the tools above. No history has been sent yet.

**Step 2.4. The runner sends the first message to the engine.**

*Input:* the runner has the history block from step 2.2 and the user's message from step 1.2. It writes one line to the engine's standard input. The text is the history block, a blank line, and then the user's message:

```json
{"type":"user","message":{"role":"user","content":"This is fork fork_ab12cd34ef of chat chat_htj2j6mjtg. Its conversation so far follows; …\n\n<message id=\"nam3bmmrt0\" role=\"assistant\">\n…\n</message>\n\nWhy is the digest capped at 30 forks, and why the oldest ones?"}}
```

*Output:* the runner marks the turn as open (`startTurn`), and the runner clears its copy of the history, so that it never sends it again in this container. In the database, `fork_runs.status` stays `working`.

**Step 2.5. The engine answers.**

*Input:* the engine reads the line, then calls the model, which sees the system prompt, the tools and the history block with the user's message.

*Output:* the engine prints lines on its standard output. The runner turns each one into an event. This is what the lines look like:

```json
{"type":"system","subtype":"init","session_id":"3f9c2a7e-…","model":"claude-sonnet-5-5"}
{"type":"assistant","parent_tool_use_id":null,"message":{"model":"claude-sonnet-5-5","content":[{"type":"tool_use","name":"mcp__chat__set_fork_summary","input":{"summary":"Why the fork digest is capped at 30"}}],"usage":{"input_tokens":2,"cache_creation_input_tokens":65495,"cache_read_input_tokens":0}}}
{"type":"assistant","parent_tool_use_id":null,"message":{"model":"claude-sonnet-5-5","content":[{"type":"text","text":"The cap is `maxDigestLines` …"}],"usage":{"input_tokens":2,"cache_creation_input_tokens":377,"cache_read_input_tokens":65495}}}
{"type":"result","result":"The cap is `maxDigestLines` …","is_error":false,"modelUsage":{"claude-sonnet-5-5":{"contextWindow":1000000}}}
```

This table says what the runner and the daemon do with each line:

| Line | What the runner makes of it | What is written to the database |
|---|---|---|
| `system` with `init` | A `session` event with the session id. | `fork_runs.session_id` is set to `3f9c2a7e-…`. The next start of this fork uses `--resume` with it. |
| `tool_use` of `mcp__chat__set_fork_summary` | A `tool` event, with a line of text for the page: "Using set fork summary". | A row in `activities`, shown collapsed after the user's message. It is never part of the fork's context. The tool call itself writes the new summary to `forks.summary` and sets `needs_summary` back to 0. |
| `usage` on the first request | A `usage` event. The context size is the three token counts added: 2 + 65,495 + 0 = 65,497. | `fork_runs.context_tokens` is set to 65,497, and the page shows it. |
| `text` before a tool call | The runner keeps it. When a tool call follows, it is saved as activity. | A row in `activities` of kind `text`. |
| `tool_result` in a `user` line | A `tool-result` event, naming the call it answers. The runner sends it for the step it made of that call, its secrets masked, then cut to its first 1 KB and last 3 KB as a factory transcript's entries are (`keptToolResult` in `packages/shared/src/tool-result.ts`). Masking covers only an `Authorization: Bearer` header's token and tokens that start with `sk-ant-`, `ghp_`, `gho_`, `ghs_` or `github_pat_`; any other secret is kept as the tool printed it. | `activities.result` of that step, masked and cut again by the daemon. The page opens the step to it. A fork the terminal session answers gets its steps' results from the plugin's `post-tool-use` hook instead, the same way ([plugin.md](plugin.md)). |
| `result` | A `turn-finished` event. | The answer is written as a new row in `messages` (role `assistant`). `fork_runs.context_window` is set to 1,000,000. The daemon marks the user's message as answered and the run as idle. |

### Phase 3: a new message in the same session

**Step 3.1. The user writes a message,** with a comment on a quoted answer:

```text
[c:15wz1ze8js]
> My earlier answers are 84% of that history.
Is this repeated every turn?
```

*Output:* the daemon writes it to `messages` as a user message. It first waits in the submissions queue, as in step 1.1.

**Step 3.2. The runner learns about the message.** While the container is alive, the runner keeps asking the daemon whether there is new input (`POST …/input`). Each call waits up to 30 seconds and returns at once when a message appears. The reply holds the messages, and also the current model, coding switch and allowed hosts, which the runner compares with the container's (see phase 7):

```json
{
  "messages": [{ "id": "msg_…", "text": "[c:15wz1ze8js]\n> My earlier answers are 84% of that history.\nIs this repeated every turn?" }],
  "others": "Meanwhile in this chat's other forks (read one with read_fork if it matters here):\n- [fork_h652qxg32z] Compare Chat Explorer to T3 Code: 2 new messages\n\nThe user decided on your requests:\n- Request req_8tx3scnj8d, approved by the user:\n  - Message fork fork_z7rn14abb8: done (msg_x9k2…)",
  "stop": false,
  "restart": false,
  "model": "sonnet",
  "coding": false,
  "network": { "hosts": [], "registries": [], "credentials": [] }
}
```

The `others` text is built by the daemon: the first block lists the other forks that have new messages since the engine last heard (`othersUpdate`), and the second block lists the requests the user has decided since (`takeOutcomes`). When no other fork changed and no request was decided, `others` is `null`. The daemon marks both blocks as reported, so they are never sent twice.

**Step 3.3. The runner sends the message to the engine.** The runner opens the turn if it isn't open, then writes one line to the engine's standard input. The history was cleared in step 2.4, so only `others` goes in front of the user's text:

```json
{"type":"user","message":{"role":"user","content":"Meanwhile in this chat's other forks (…):\n- [fork_h652qxg32z] Compare Chat Explorer to T3 Code: 2 new messages\n\nThe user decided on your requests:\n- Request req_8tx3scnj8d, approved by the user:\n  - Message fork fork_z7rn14abb8: done (msg_x9k2…)\n\n[c:15wz1ze8js]\n> My earlier answers are 84% of that history.\nIs this repeated every turn?"}}
```

**Step 3.4. A message that arrives while a turn is running.** The runner keeps asking for input during a turn. When a new message comes, it is written to the same standard input in the same way, with the same blocks in front of the first message of the batch. The runner does not open a second turn, since the turn is already open. How Claude Code treats a message that arrives in the middle of a turn is its own behaviour, and I haven't checked it.

### Phase 4: a turn

A turn is everything the engine does between receiving a message and printing its `result` line.

**Step 4.1. Input:** the line from step 3.3 on the engine's standard input. The model sees it together with everything before it in the session.

**Step 4.2. The engine works.** It may call tools: reading files, searching the web, or calling the app's own tools such as `read_fork`. Each call and each answer from a tool is added to the session and stays there. Here are the lines of a short turn:

```json
{"type":"assistant","parent_tool_use_id":null,"message":{"model":"claude-sonnet-5-5","content":[{"type":"text","text":"I'll check the code first."},{"type":"tool_use","name":"Read","input":{"file_path":"/Users/…/run-context.ts"}}],"usage":{"input_tokens":2,"cache_creation_input_tokens":4039,"cache_read_input_tokens":65872}}}
{"type":"assistant","parent_tool_use_id":null,"message":{"model":"claude-sonnet-5-5","content":[{"type":"text","text":"**No.** The history is sent once per session. …"}],"usage":{"input_tokens":2,"cache_creation_input_tokens":762,"cache_read_input_tokens":69911}}}
{"type":"result","result":"**No.** The history is sent once per session. …","is_error":false,"modelUsage":{"claude-sonnet-5-5":{"contextWindow":1000000}}}
```

**Step 4.3. The runner and the daemon record it,** line by line, in this order:

1. The text "I'll check the code first." is kept. Because a tool call follows it, it is written to `activities` as a line of kind `text`.
2. The `Read` call is written to `activities` as "Reading run-context.ts", kind `tool`. What it returned, once it comes, is kept in that row's `result`.
3. Each `usage` line updates `fork_runs.context_tokens`: 69,913 after the first line and 70,675 after the second.
4. The `result` is the final answer. The runner posts it as an assistant message in `messages`, unless it is exactly `[no reply]`, in which case nothing is posted.
5. The runner tells the daemon the turn is finished, with the id of the newest message it sent. The daemon marks that message and the ones before it as answered, and sets `fork_runs.status` to `idle`. The runner starts counting the 10 minutes after which an idle container is closed.

If the engine calls the `add_part` tool during the turn, the part is posted at once and it is not shown as activity. The daemon checks the ids in its `refs` against the chat's comments and messages, refusing an unknown one, and writes them as the tag line the page reads. A part goes at the end of the fork's open answer, joined with a blank line, and starts a new answer when the reader has read the open one, 30 s have passed since its last part, something else came after it in the fork, or another lease or turn wrote it (`packages/backend/src/store/answer-parts.ts`). The final text goes the same way, as the turn's last part, and covers only what is left. A part's `brief` is the fork's Brief, kept with the answer the part lands in; a part with only a `brief` keeps it with the turn's newest answer.

**A failed turn.** If the `result` line has `is_error` set to true, the runner treats the turn as failed and fails the fork with the text of the result. I did not read the body of that failure handling, only where it is called.

### Phase 5: the container stops

Each case says what starts it, and what the runner and the daemon do.

**Step 5.1. The container has been idle for 10 minutes.** *Input:* nothing. No message has arrived and no turn is open. *Output:* the runner closes the engine's standard input, so Claude Code exits by itself with code 0. If it hasn't exited after a short time, the runner kills the container. The container is removed (`--rm`), the credentials folder is deleted, and `fork_runs.status` stays `idle`. The Claude Code session file stays on the host, in the fork's `claude-projects` folder, so the session can be resumed.

**Step 5.2. A turn has produced no event for 10 minutes.** *Output:* the runner fails the fork with the text "The answer stopped making progress."

**Step 5.3. The user presses Stop.** *Input:* the next reply from the daemon to the runner has `stop` set to true (the heartbeat and the input call both carry it). *Output:* the runner kills the engine at once. It records the activity "Stopped" after the newest message and tells the daemon the run stopped. No answer is posted.

**Step 5.4. A setting changed: the model, the coding switch or the credentials, or a restart was asked for.** *Input:* the reply to the input call, with a new message and a value that differs from the container's. *Output:* if no turn is open, the runner closes the container, and the message waits for the next claim. If a turn is open, nothing changes until it ends. The next claim starts a new container, as in phase 6. Phase 7 follows this case for a model change.

### Phase 6: the container resumes

**Step 6.1. The runner claims the fork again,** because a message is waiting and the earlier container is gone. The daemon writes a new lease to `fork_runs`, as in step 2.1. This time `fork_runs.session_id` holds the session from step 2.5, so the lease has it:

```json
{
  "forkId": "fork_ab12cd34ef",
  "explorationId": "chat_htj2j6mjtg",
  "leaseId": "lease_c3d…",
  "sessionId": "3f9c2a7e-…",
  "toolsToken": "…"
}
```

The runner reads a non-empty `sessionId` as "this fork has run before", and sets `resume` to true.

**Step 6.2. The runner asks for the context,** now with `resume` set to true.

*Input:*

```json
{ "leaseId": "lease_c3d…", "resume": true }
```

*Output:* the daemon returns the system prompt and the settings, and no history. It does not mark the chat as heard now, because the resumed engine hears from now on.

```json
{
  "model": "sonnet",
  "coding": false,
  "network": { "hosts": [], "registries": [], "credentials": [] },
  "systemPrompt": "You are Claude, answering in Chat Explorer: a chat app where …",
  "history": null
}
```

The system prompt is built again from the code and the settings of this moment. If the prompt in the code changed since the session began, or the fork's allowed hosts or credentials changed, the engine gets the new version now.

**Step 6.3. The runner starts a new container.** The arguments are the same as in step 2.3, except that `--resume` with the session id takes the place of `--session-id`:

```text
claude -p … --model sonnet --resume 3f9c2a7e-… --tools WebSearch,Read … --append-system-prompt "You are Claude, answering in Chat Explorer: …"
```

Claude Code opens the session file from the host and has the whole earlier conversation, without anything being sent.

**Step 6.4. The runner sends the waiting message.** The text has the update blocks and the user's message, and no history:

```json
{"type":"user","message":{"role":"user","content":"Meanwhile in this chat's other forks (…):\n- [fork_30bsvysr0y] Review PR #12: archive a fork without its children: 4 new messages\n\nWhat about switching models?"}}
```

**Step 6.5. The engine answers,** with the same kinds of lines as in phase 4. The first request of the resumed container has to carry the whole session. What that costs depends on the prompt cache. From this fork's own transcript, a resume after a gap of 16 hours (real numbers):

```json
{"input_tokens":2,"cache_creation_input_tokens":121591,"cache_read_input_tokens":0}
```

The runner reports a context of 121,593 tokens. The next request in the same turn reads it from the cache:

```json
{"input_tokens":2,"cache_creation_input_tokens":2507,"cache_read_input_tokens":121591}
```

### Phase 7: the model changes

**Step 7.1. The user changes the model** under This fork, from Sonnet to Opus.

*Output:* the daemon saves the new value in `forks.model`. Nothing reaches the engine and no tokens are used. The container that is running keeps starting with `--model sonnet`.

**Step 7.2. The user writes a message.** The runner's input call (step 3.2) now returns the message together with the new model:

```json
{ "messages": [{ "id": "msg_…", "text": "Please go on." }], "stop": false, "model": "opus", "coding": false, "…": "…" }
```

**Step 7.3. The runner sees the difference.** It compares `model` in the reply (`opus`) with the model the container started with (`sonnet`). No turn is open, so it closes the container, as in step 5.4. The message is not sent to the old engine. If a turn were open, the runner would wait for it to finish.

**Step 7.4. The runner claims the fork again and starts a new container,** with the same session and the new model:

```text
claude -p … --model opus --resume 3f9c2a7e-… … --append-system-prompt "You are Claude, answering in Chat Explorer: …"
```

The context request has `resume` set to true, so the reply is as in step 6.2, with `"model": "opus"` and `"history": null`.

**Step 7.5. The runner sends the message,** in the same form as step 6.4. The engine is not told that the model changed.

**Step 7.6. The engine answers.** The `init` line names the new model. The first request is not in Opus's cache, so the whole session is written to it again:

```json
{"type":"system","subtype":"init","session_id":"3f9c2a7e-…","model":"claude-opus-5-5"}
{"type":"assistant","…":"…","message":{"model":"claude-opus-5-5","content":[…],"usage":{"input_tokens":2,"cache_creation_input_tokens":134000,"cache_read_input_tokens":0}}}
```

The number 134,000 stands for the size of the session at that moment, and is not a real measurement. Later requests read it from the cache. The context size on the page now comes from the new model's results.

### Phase 8: a session that is not resumed

*Input:* a fork whose `fork_runs.session_id` is empty, even though it has run before, as after a split that couldn't cut its session (section 8).

*Output:* the runner treats it as a new session, as in phase 2. The fork gets a history block, the digest and the notes index again. A fork that has a Brief of its own starts from it, with the messages after it (section 2a).
