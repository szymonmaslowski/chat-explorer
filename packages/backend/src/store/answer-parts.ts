// A runner fork, or the terminal session, answers in parts. A part goes at the end of the fork's open
// answer, so the reader sees one answer grow, until something cuts it: then the part starts a new
// answer.

// How long an answer stays open after its last part.
export const partCutAfterMs = 30_000;
// Whether the reader's reading an answer cuts it, even while the turn that writes it runs.
export const readCutsAnswer = true;

// The answer a fork's parts go into, as remembered while a lease runs, or a terminal session
// answers: `leaseId` is then the session's shim id.
export interface OpenAnswer {
  messageId: string;
  leaseId: string;
  lastPartAt: number;
}

// Whether a part goes at the end of the open answer; false starts a new answer.
export function appendsToOpenAnswer(
  open: OpenAnswer | undefined,
  now: { leaseId: string; tipMessageId: string | null; openReadAt: number | null; at: number },
) {
  if (!open) return false;
  if (open.leaseId !== now.leaseId) return false;
  if (now.tipMessageId !== open.messageId) return false;
  if (readCutsAnswer && now.openReadAt !== null) return false;
  return now.at - open.lastPartAt < partCutAfterMs;
}
