# Forks: how one starts, and how a split moves one

A chat is a tree of forks. This page covers what a fork's engine starts from, what a fork's path is, and what a split moves from one fork to another. What the engine is told in each turn is in [agent-context.md](agent-context.md), and how the engine's sessions are copied and cut in [engines.md](engines.md).

## Paths

- **A message points at the one before it** (`messages.parent_id`), so a fork's conversation is a chain from its newest message (`forks.tip_message_id`) back to the chat's first one: its **path** (`pathTo` in `packages/backend/src/store/store.ts`).
- **A fork's path runs through its parent.** A child starts after one of its parent's messages, its **branch point** (`forks.base_message_id`), so its path is the parent's path up to that point, then the child's own messages.
- **Moving a message to another fork changes no path:** the chain of `parent_id`s stays as it was. A split uses this: it changes which fork holds the messages, and where each fork's path ends.

*Why:* one chain per chat, rather than a copy per fork, lets every fork read its history without copying it, and lets a split move messages without rewriting them.

## How a fork starts

A fork's engine gets its conversation once per session, in the first message of a new session. The **context builder** (`buildRunContext` in `run-context.ts`) writes that conversation, in one of these ways ([agent-context.md](agent-context.md#2a-where-a-new-session-starts-from) has the details):

1. **Its own Brief,** when it has one: after a lost session, a change of engine, or when its session couldn't be cut after a split. The Brief stands for the messages it covers, and the messages after the cover follow it.
2. **Its parent's Brief as of the branch point,** for a child's first session. `StartingBriefs.asOf` (`starting-brief.ts`) finds it:
   1. `covered`: the parent's Brief covers the branch point.
   2. `asked`: the branch point is the parent's newest message, its Brief is behind, and its session is warm and idle, so the parent is asked for its Brief first and the child waits up to a minute.
   3. `with-gap`: the parent's Brief ends before the branch point, and the messages after its cover go along.
   4. `remembered`: an earlier child of the same point started from a Brief that the parent's has since moved past.
   5. `written`: the writer writes a Brief as of the branch point from the parent's messages.
3. **The newest messages,** within the budget, when no Brief can be used.

**The path test.** A Brief can stand for a fork's messages only when the message it covers is on that fork's path, at or before where the fork starts. A Brief that covers a message after that point, or off the path, would tell the fork about conversation it never had. Every way above applies it, and so does a split, for the Brief it leaves each fork.

*Why a Brief:* a Brief of at most 3,000 characters stands in for up to 120,000 characters of messages, which every later request of the session would read again.

## Splits

"Move from here into a new fork" on a message of the user's splits the fork there. Say fork A holds messages 1 to 10, and the user splits at their message 7. A keeps messages 1 to 6, and message 6 is the agent's answer. The new fork B, a child of A at message 6, gets messages 7 to 10, with what hangs on them: comments, bookmarks, steps, notes made from them, and the forks branched from them.

A split is meant to leave B where A was, and A where it was at message 6. So B takes A's session, Brief, settings and run, not just its messages.

The split is `ForkSplits.split` (`packages/backend/src/store/fork-split.ts`), around one transaction, `ChatStore.splitFork`. It refuses a message that doesn't follow one of the agent's answers in the same fork, and a fork that is answering. It also refuses a coding fork while no runner is online: "Start the runner to split a coding fork: it copies the workspace." *Why:* only the runner reaches the workspaces, and a split whose copy waits for a runner would hold A back until one starts.

The confirmation of "Move from here into a new fork" says, for a coding fork, that its workspace is copied, with its size: "about 1.2 GB, as of <time>", or "size not measured yet". The runner measures a coding fork's workspace after each of its turns (`workspace-size`, with `workspaceSize` in the disk guard) and the daemon keeps it on the fork's run (`fork_runs.workspace_size_bytes` and `workspace_measured_at`). *Why:* a large workspace takes disk space and time to copy, which the user should know before they split.

### Before the transaction

1. **A's Brief first.** When A's Brief doesn't cover its newest message, A's session is warm, and the runner answers A, A is asked for its Brief with the on-demand ask, and the split waits for it, up to a minute. Otherwise the split goes ahead with the Brief A has.
   *Why:* B takes A's Brief, and a warm session writes an up-to-date one for a tenth of a cold read. A cold ask would cost more than the gap it closes.
2. **A's idle engine closes.** An idle container keeps its lease for up to 5 minutes, and a running engine would go on with the whole session, so a cut can't be set while it runs. The split asks the runner to let the container go (`requestRestart`, as after a settings change) and waits up to 30 seconds for the lease to be released. If it isn't, the split is refused: "This fork's engine didn't close in time. Try the split again in a moment."

### In the transaction

- **Settings.** B gets A's coding switch, model, engine, allowed hosts, registries, credentials, awareness and Brief rules. Coordination and the autonomous areas stay off: they grant power of their own, which the user gives a fork on purpose.
- **Board.** B goes in A's column, right after A. When A has no column, being the main fork or ungrouped, B goes where a new child goes.
- **The Brief.** When the message A's Brief covers is still on A's path after the split (message 6 or earlier), the Brief is still true of both forks: A keeps it, and B gets a copy. Otherwise it describes B alone: it moves to B, and A has none until one is written (below).
- **Sessions.** When A has a session and the runner reported that its engine can copy and cut sessions (`sessionOperations` in its capabilities):
  - B gets a copy of A's session under the same id (`copySessionFrom`), so B's engine remembers messages 7 to 10. The copy waits while A's engine holds a lease, so once B has something to answer, an idle A, such as one that just answered the Brief ask, lets its container go (`owedToSessionCopy`) rather than keep it for minutes;
  - A's session is cut where the turn that ended at message 6 ended (`cutSessionAt`), so A's engine forgets them.

  When the cut is refused (no turn of the session ended at message 6, or it ended in an earlier session), or the engine can't copy or cut, A's session is cleared (`clearSession`), and A's next turn starts a new session from its Brief. When A has no session, B gets none either.
  *Why:* A must not go on remembering messages it no longer holds, and a new session built from a Brief costs less than a wrong one.
- **B's run.** B gets a run row with A's engine and A's place in what the chat's engines hear of each other (`others_seen_rowid`), so B's first "Meanwhile" update starts where A's would have. When the newest message A's runner handled is among the moved messages, B takes it too, so B's runner doesn't answer them again. A's cursor is left as it is: runs compare cursors by the order messages were written in, so a cursor on a moved message still marks all of A's kept messages as handled, and A's next message as new.
- **Requests** asked under the moved messages move to B.
- **Notices.** Each fork gets a notice (`forks.notices`), said once in front of its next message, in the new session's conversation, in front of a resumed engine's next message, or with the fork handed to the terminal:
  - B hears its new id, to use in links and `read_fork`, that it is A's child after message 6, and to set a summary. A coding B hears about its workspace once it is copied (below).
  - A hears that the messages after message 6 went to B. A coding A hears that its workspace still holds the changes made in them.

- **The workspace,** for a coding fork: B's run gets `workspace_copy_from` = A (below).

### The workspace of a coding fork

The daemon can't reach the runner's folders, so the runner copies A's workspace into B's, as it copies a session.

- **B is claimed for the copy,** even with nothing to answer: its lease carries `workspaceCopyFrom`. The runner copies before anything else, reports it (`workspace-copied`), then goes on to answer B's messages if it has any, or lets B go.
- **Neither fork takes a turn until the copy is done.** B only copies on that claim, and A isn't claimable while a fork's `workspace_copy_from` names it. *Why:* A's files must not change while they are copied, or B would get a mix of two moments.
- **The copy** (`packages/runner/src/workspace-copy.ts`) takes both paths from the engine's folders (`forkFolders`), and checks the fork ids first, as they name the folders. It refuses a target that isn't empty, and a copy that would leave less free space than the disk guard keeps (`copyRefusal`). It uses `fs.cp` with `verbatimSymlinks` and without following links, so a link the agent planted in its workspace is copied as the link itself, never what it points at on the host, and clones files where the disk can (`COPYFILE_FICLONE`), so the copy takes little room until one side changes. A workspace A never had copies as an empty one.
- **B's notice** says its workspace is a copy of A's with A's branch checked out, and that it must create a branch of its own, `fork/<B>/<topic>`, before it commits. *Why:* both forks would otherwise push to the same branch.
- **If the copy fails,** B starts with an empty workspace, its notice says why, and A is free to take turns again. The copy goes to a folder beside B's and is renamed into place once whole, so a copy that fails, or dies with the runner, leaves nothing behind. A copy found finished after the runner died before reporting it is left as it is: the target isn't empty, so the copy refuses, and the notice says the workspace was left as it was.

### After the transaction

**A's Brief, as of message 6,** when the Brief A kept doesn't cover it already:

- When A's session is warm, as in step 1, and its cut is set, A is asked for its Brief. Its next run starts with the cut and the ask, so the reply covers message 6. The ask's turn records no session entry.
- Otherwise the writer writes it, from A's messages up to message 6, in a runner's short completion (the `brief-writes` runner job). It is kept only if A's Brief is still as it was after the transaction (`keepWrittenBrief`), so a Brief A's agent writes meanwhile wins.

A's next turn never waits for either.

### Limits

- Links to moved messages still name A.
- The writer's queue and the Brief ask are kept in memory: after a daemon restart, A writes its own Brief with its next reply. A write a runner took and never sent back, as when it died, is handed out again after two minutes; one for a fork that is gone is dropped.
- A coding A takes no turn until the runner has copied its workspace, so if the runner stops right after a split, A waits for it to start again.
