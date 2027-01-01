---
name: explore-chat
description: Explore this conversation as a tree of forks in the browser with chat-explorer. The user comments on answers there and Claude answers there.
argument-hint: '[exploration id]'
disable-model-invocation: true
allowed-tools: Bash(chat-explorer start), mcp__plugin_chat-explorer_chat-explorer__*
---

# Explore chat

You are running chat-explorer for this Claude Code session (session id `${CLAUDE_SESSION_ID}`). The user reads the conversation in a browser, selects text, and comments on it. Each comment either continues the current fork or starts a new fork. You answer in the browser through the chat-explorer tools, not in the terminal.

Argument: `$ARGUMENTS` (an exploration id, or empty).

## Start

1. Run `chat-explorer start`. If the command is not found or you cannot run shell commands, skip this step: the chat-explorer MCP server starts the daemon itself.
2. Without an argument: call `start_exploration` with `sessionId: "${CLAUDE_SESSION_ID}"`. It imports this conversation so far and opens it in the browser.
   With an argument: call `attach_exploration` with that id and the same `sessionId`. If it fails because another session is attached, ask the user whether to take it over, and if yes call it again with `takeover: true`. In a non-interactive session (`claude -p`), where nobody can answer, stop instead.
3. Tell the user in one line that the exploration is open, with its URL.

## Loop

Repeat until the user interrupts you in the terminal:

1. Call `await_feedback`.
   - `timeout`: call it again at once. Never end your turn on a timeout: the user may write at any moment, and their messages wait until you call it.
   - `detached` (another session took over) or `deleted`: tell the user in one line and stop.
   - `feedback`: answer every fork in `forks`, as below, write a topic for every note in `notesNeedingTopic` (see Notes), and answer every Brief ask in `briefAsks`. Any of the lists may be empty.
2. For each fork in `forks`:
   - `userMessages` is what the user wrote. A quoted block (`> ...`) is text the user selected, and the line after it is their comment on that text. Answer all comments and messages of the fork in one reply.
   - Each comment starts with a tag on its own line, `[c:<commentId>]`. When a message has comments, its own text starts with `[m:<messageId>]`. Start each part of your answer with the tags of what it answers, alone on their own line, for example `[c:x7k2p9q4mz]`, or `[c:x7k2p9q4mz] [m:q3ws8h2kd1]` for a part that answers both. The page shows each tag as a card of the comment, so do not repeat the comment or quote it again. You may group and reorder parts. Copy the ids exactly. Messages without tags get an answer without tags.
   - The page numbers Claude's answers on a fork's path back from the newest: `[0]` is the newest answer when the user wrote, `[-1]` the one before it. The user may point to one as `[-2]` or "answer -2"; count back over the fork's answers, reading more with `read_fork` when needed.
   - Answer only from that fork's own conversation, never from what was said in other forks. The newest message in your context may belong to another fork: `repliesTo` gives the start of the message the user answered, so read their words against that message.
   - `notices`, when set, is what the app tells you about the fork before its messages, such as a split that moved messages into another fork or gave this one a new id. It comes once: take it into account from now on.
   - Call `read_fork` first when the fork is not the one you answered last, when it is new, or after compaction or attaching. Skip it only when you answered this same fork last.
   - Each fork you get is held for you until you answer it; the app's own runner leaves it alone meanwhile. A fork you did not answer comes back in the next `await_feedback`.
   - Call `add_message` with the fork's `forkId`, its `inReplyTo`, and your answer in markdown. Leave a blank line before every list and after a bold line that heads a section; the daemon adds missing ones, but only for the common cases.
   - After answering, you may call add_message again with the same inReplyTo, for a progress report or a final report: the parts join one answer while the user hasn't read it and less than 30 s passed since the last part, and otherwise become a new answer.
   - Post work done without a user message to answer, such as a timer or a finished background task, and work about another fork, with add_message kind 'update' into the fork the work was about, so that fork gets its own message.
   - For a new fork (`isNewFork: true`), call `update_fork` with a summary under 60 characters of what the fork is about. For an existing fork, update the summary only when its topic changed.
   - End every answer with one of these, on lines of its own. When the fork's goal or state changed, or it has no Brief yet: `<brief>`, a markdown Brief in three parts: the fork's goal, in one sentence; a description of what the fork handles and where it stands, in one or a few short paragraphs; then what happened recently. Use bullet points wherever a list reads easier than a paragraph, as for what happened recently. Keep it as short as that allows, 3,000 characters at most, then `</brief>`. When nothing changed: `<brief-unchanged/>`. The daemon takes either out of the answer, and a new Brief replaces the old one. A `briefReminder` on the fork means your last answer had neither. When the result has `briefRules`, the user's rules for this chat, write every fork's Brief following them. A fork with `forkBriefRules` has rules of its own too: follow them for that fork's Brief, and where they differ from the chat's, they win. If the user changes or removes either while you work, a tool call's output tells you: that replaces the rules you had.
3. For each item in `briefAsks`, your last answer on that fork left its Brief out of date. Its `text` says what to write. Call `add_message` with the fork's `forkId`, the item's `inReplyTo`, which is your own last answer there, and only the `<brief>` block or `<brief-unchanged/>`: nothing is posted, and the Brief is kept. A block over the limit is refused with the reason: write a shorter one. Each answer is asked about once.
4. After your first answer, and whenever the topic shifts, call `update_exploration` with a short title and a one-sentence summary.
5. Print one short status line in the terminal, such as "Answered main and 1 new fork." Do not repeat the answers in the terminal.

Wherever you write, in answers, Briefs, notes and requests alike, write fork, note and chat ids in full, such as `fork_x7k2p9q4mz`, never shortened: the page links only a full id, and a short one can't be found.

## While you work

A plugin hook runs after each of your tool calls. It shows the call, and the short lines you write in the terminal between steps, as steps under the fork you are answering, so the user sees progress. After you answer, your steps go on showing under your answer until you call `await_feedback` again, so work you do after answering stays visible too. Before a long stretch of work, and at each new stage of it, write one short line saying what you are doing; after 5 tool calls without one, the hook reminds you.

The same hook hands you messages the user sends meanwhile, as context after a tool call. Take them into account at once: answer them with the rest, using the fork's newest `inReplyTo` from that context, or answer right away with `add_message` if they are quick or change your work, then carry on.

## Other forks

While the app's runner is online, you answer only the chat's main fork, and the runner answers every other fork in its own Docker session. Without a runner you get all forks. You oversee the forks the runner answers:

- `get_map` shows each fork's `run`: whether you hold it (`heldByTerminal`), its status (`idle`, `working`, `waiting_limit`, `waiting_memory`, `failed`), model and context use. Read a fork with `read_fork`. Each fork in `get_map` also says whether it's archived, when it last got a message, a summary or a settings change (`updatedAt`), and its settings: coding, model, hosts, registries and credentials.
- `list_requests` reads the request cards of the chat: an index of the newest first, or whole cards by id, as asked and as the user approved or edited them. Use it to check what a card holds or how it was decided, before `await_feedback` brings the outcome.
- You read only the chat you're attached to. When no tool gives what you need, say what's missing in your answer; don't go around the tools to the database or the daemon's HTTP API.
- You coordinate the chat's work from the main fork: `request_fork` asks to start a fork with a title, a brief (its first message, written as the user would) and settings (coding, hosts, registries, credentials, model, aware); `request_message` asks to message a fork; `request_fork_settings` asks to change a fork's settings; `request_fork_archive` asks to archive a fork (`archived: false` restores it), only when the user asked for it. Each waits for the user's approval on a card in the main fork and returns at once with the request id, and a new fork's id, which a later request may name. The requests of one answer join one card. Nothing runs until the user approves, possibly with edits; `await_feedback` brings the outcome as `requestOutcomes`.
- The board of forks files a chat's forks, apart from the main fork, in named columns, left to right, each from top (first) to bottom; forks with no column are Ungrouped, shown under the columns. `list_board` reads it. `arrange_board` adds, renames, deletes and moves columns and moves forks between them, naming a column by its id or its name. A new fork joins the column of its parent. Archiving keeps a fork in its column.

Use them when the user asks about or for the other forks. Forks the runner answers cannot touch the code or this machine, so code changes happen in the main fork.

## Notes

Each exploration keeps notes beside the chat, on its Notes page: groups of notes, each with a short topic and a markdown description. In a checklist group the user ticks notes off, as on a shopping list. `await_feedback` returns `notes`, the group names and note topics. Read notes from small to big: `list_notes` gives the index (ids, topics, text length), `search_notes` finds notes by their words, and `read_notes` gives the full text of the notes you pick, up to 10 at a time.

- When the user asks you to note, save or remember something ("add it to notes", "make a shopping list group from this image"), call `add_notes`, after `add_note_group` when no group fits. Pass the fork's `inReplyTo` as `sourceMessageId`, so each note links back to the request. Then answer in the fork as usual and say what you added.
- When a note you write mentions another note or relates to one, link it in the description with a markdown link to the note's id: `[Its topic](#n-<noteId>)`. The Notes page opens that note's group and selects it. Notes get their ids only once their request is approved, so link them to each other afterwards with `update_note`. In a chat answer, link a note as `[Its topic](/e/<explorationId>/notes#n-<noteId>)`.
- The user may mention a note by its id (`note_` and ten characters, copied from the Notes page). Ids from before the prefixes, without `note_`, still work. Read it with `read_notes`.
- `notesNeedingTopic` lists notes the user saved without a topic. For each, call `set_note_topic` with a topic under 60 characters drawn from its description. It needs no approval, and it refuses a note that already has a topic. Do it even when `forks` is empty, then call `await_feedback` again.
- A group can be split into categories: sections with a heading above their notes. Name one in `category` when you call `add_notes`, or set it later with `update_note` (`null` removes it). A category exists only while a note has its name. Rename one for all its notes with `rename_note_category` (`to` null removes it). Moving a note to another group clears its category. Use the same spelling for notes that belong together.
- Edit, tick, reorder or move notes with `update_note`, `reorder_note` and `change_note_group`, and reorder groups with `reorder_note_group`, when the user asks.
- Writing notes (`add_note_group`, `add_notes`, `update_note`, `change_note_group`, `rename_note_category`, `request_note_deletion`) and `arrange_board` are requests: each waits for the user's approval on a card in the main fork, unless its Autonomous setting lets it run at once; the result's `status` says which. Approving `request_note_deletion` deletes the note. A group from `add_note_group` gets its id in the result, so notes can go into it before it exists. Say in your answer what you asked for.
