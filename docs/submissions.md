# How a submit becomes messages and forks

What happens to what the reader submits: it waits in a queue, where it can still be cancelled, until the agent takes it as a fork's input. Then one transaction turns it into messages and forks. The code is in `packages/backend/src/store/store.ts` (`deliverQueued`, `cancelSubmission`, `pendingForks`), `runs.ts` and `feedback-hub.ts`.

## States

- **Submit** creates a `submissions` row with status `queued`, and the fork's draft comments become `queued` with it. It creates no message and no fork.
- **Delivery** sets the submission to `delivered` and its comments, inline and fork, to `submitted`.
- **Cancel** deletes the submission, and its comments go back to `draft`.

The queue means an answer lands right after the message it answers. A second submit to a fork that is being answered waits, and becomes a message only when the agent takes the fork's input.

## When delivery happens

- **The runner** takes the chat's queued submissions when it asks for a fork's pending input (`pendingInput` in `runs.ts`), then reads the fork's new messages.
- **A terminal session** takes them inside `await_feedback`, in the hub's lookup of pending forks (`feedback-hub.ts`).
- **A submission that starts a new fork** is delivered earlier, as soon as the fork it came from is looked at (`deliverNewForks` in `runs.ts`). Until then it sits on that fork, which looks as if it needed an answer, and the new fork it makes doesn't exist yet for anyone to claim.

## What delivery does

`deliverQueued` runs in one transaction, for all the chat's queued submissions:

1. **A submission with a new fork** (the reply box's **New fork**) comes first. The new fork starts at the source fork's tip, before the replies below move it, so it starts where the reader saw the fork end. Its first message is the reply, with the submission's inline comments and files. The submission's fork comments still start forks of their own.
2. **The other submissions** are grouped by fork. All queued submissions for one fork, in the order they were submitted, become one user message: their reply texts, joined by blank lines. The inline comments are attached to that message, and the files of each submission become the message's files. A fork that gets no text, no inline comment and no file gets no message.
3. **Each fork comment** starts a new fork. Comments of one fork group (`fork_group_id`) start one fork together. The reply text is not part of it: it goes only to the submission's own fork, as its reply, and never to the forks its comments start.
4. **Every submission** becomes `delivered`, and the events for the new messages, forks, comments and files are published.

## Which forks wait for an answer

`pendingForks` lists the forks whose tip is a user message. Every unanswered user message at the end of a fork comes back together, and the agent answers them in one reply. A fork is new when it needs a summary, or when it has a parent fork and its unanswered messages start right after its base message, so nothing on it has been answered yet.

Waiting for an answer lives in the messages, not in a record of what was handed out. A fork stays pending until its answer is written, so if a session loses `await_feedback`'s result, or dies before it answers, the fork is handed out again: to the session's next call, or to whoever takes the fork next. The runner decides what it has already handled from its own record: see [runner.md](runner.md) and [agent-context.md](agent-context.md).

## Cancel

`DELETE /api/submissions/:id` calls `cancelSubmission`. It cancels the whole submission, and only while it is `queued`: a delivered one is refused with `already_sent`. In one transaction, its comments go back to `draft`, its files are released as unsent drafts, and the submission is deleted. The reply text goes back to the page, which puts it into the fork's reply box in front of any text already there, with a blank line between (`replyDrafts.restore`). A cancel that races a delivery gets the refusal, and the page shows it.
