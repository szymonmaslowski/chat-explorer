# The plugin and Claude Code

How the plugin in `plugin/` reaches the daemon, and what it relies on in Claude Code. What the agent is told to do is in the skill, `plugin/skills/explore-chat/SKILL.md`. How the daemon starts is in [daemon.md](daemon.md).

## What is in it

- **The skill,** `explore-chat`, started with `/explore-chat [id]`. It passes `${CLAUDE_SESSION_ID}`, which Claude Code replaces in a plugin's skills, to `start_exploration` or `attach_exploration`.
- **The MCP server,** `plugin/.mcp.json`: `chat-explorer mcp`, from `packages/mcp`. Claude Code starts one for each session and keeps it until the session ends. Before its first tool call it runs the same check as `chat-explorer start`, then turns each tool call into an HTTP request. It sends the daemon a heartbeat every 15 s.
- **Three hooks,** `plugin/hooks/hooks.json`:
  - `SessionStart` with the matcher `compact` runs `chat-explorer hook post-compact`, which reminds the session which chat it is attached to, since the compaction took its memory of that.
  - `PostToolUse` for every tool runs `chat-explorer hook post-tool-use`, with a 5 s limit. It sends the call, unless it is one of the chat-explorer tools, with what it returned (the hook's `tool_response`, as text: a command's output, a file's content, nothing for an image, or the response as JSON; its secrets masked and cut to its first 1 KB and last 3 KB before it is sent, as a runner step's result is), and the agent's short status lines as steps, except those read after `await_feedback`, which end the turn before, and hands the session messages that arrived while it worked. It keeps how far it has read the session's transcript in `~/.chat-explorer/hooks/<session id>.offset`.
  - `Stop` runs `chat-explorer hook stop` at each turn end, with a 10 s limit, only for a session attached to a chat. When the turn worked with tools but posted nothing to the chat, as after a timer or a background task, its final text and steps go to the chat's main fork as an update, and to each fork of the chat the turn's work named, up to 5, with a first line saying it is work about that fork. A fork is named by a chat-explorer tool's `forkId`, by a branch `fork/<fork id>/<topic>` in a tool call, or in the result of one that acts on a branch (a push, checkout or switch, or a `gh pr` command other than `list` and `status`), or by a pull request such a `gh pr` command named or printed, whose branch the turn showed or one `gh pr view` looks up, giving up after 3 s. When the session has no `await_feedback` open, the hook sends the turn back with "Call await_feedback now.", at most twice in a row and never after the user stopped the turn by hand; then it lets the session stop and the page shows it `paused`. It keeps how far it has read the transcript, and the blocks in a row, in `~/.chat-explorer/hooks/<session id>.stop`.
- The hooks never start the daemon, and never fail: a hook that can't reach it prints nothing.

## Chats and sessions

A chat has its own id, separate from Claude's session id, so it outlives sessions: `/explore-chat <id>` in any session attaches to it later. A session attaches to a whole chat, not to one fork. Which forks it answers while a runner is online is in [runner.md](runner.md).

Only one live session is attached to a chat at a time. A session is live while its MCP server's heartbeats arrive, and stale 45 s after the last one; the next attach frees a stale attachment. `attach_exploration` fails when another holds it, unless `takeover` is true, and the session that lost it gets `detached` from `await_feedback`. A session reads and writes a chat only while attached: every tool that works on a chat, such as `get_map`, `read_fork`, `add_message` and the note tools, fails with `detached` without an attachment. Besides `start_exploration` and `attach_exploration`, only `list_explorations` works without one.

## How long a wait can last

`await_feedback` blocks until the reader submits, so it must outlast Claude Code's own limit for a tool call:

- `plugin/.mcp.json` gives the server a tool timeout of 86,400,000 ms, 24 hours.
- The tool's default wait is 23 hours (`defaultFeedbackTimeoutSeconds` in `packages/mcp/src/shim.ts`), so it returns first with `timeout` and the agent calls it again, never hitting a hard failure.
- The shim asks the daemon in rounds of 240 s. Node's `fetch` gives up waiting for response headers after 300 s.

A longer timeout costs nothing while the call is open. A short one costs a request that carries the whole conversation each time it fires, usually after the prompt cache has gone.

## What was measured in Claude Code

Checked against Claude Code 2.1.311, when the plugin was first built. Check again after a major upgrade:

- A per-server `timeout` in the MCP config, and `MCP_TOOL_TIMEOUT`, are both honoured as hard limits.
- `${CLAUDE_SESSION_ID}` is replaced in a plugin's skills, so the skill needs no hook to learn the session id.
- What a `SessionStart` hook with the matcher `compact` prints reaches the model.
- A message typed while Claude works is not a `user` record in the transcript but an `attachment` of type `queued_command`. The import reads those.
- Subagents write their own transcript files, not the session's file.

The rules for turning a transcript into messages are the code and comments of `packages/backend/src/import/transcript.ts`. The daemon finds a session's transcript in `~/.claude/projects/*/<session id>.jsonl`, or under `CLAUDE_CONFIG_DIR` when it is set.
