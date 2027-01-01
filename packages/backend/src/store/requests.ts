import { isHostPort, matchesHostPattern, maxAllowedHosts } from '@chat-explorer/shared/network.js';
import {
  allowableAreas,
  allowAreaNames,
  autonomousAreaOf,
  createdBy,
  defaultAutonomousForksPerHour,
  describeAction,
  editedFields,
  targetOf,
  type ActionRequest,
  type BoardBefore,
  type RequestAction,
  type RequestDecision,
  type RequestDraft,
  type RequestItem,
  type RequestOrigin,
  type RequestRead,
  type RequestStatus,
  type RequestSummary,
} from '@chat-explorer/shared/requests.js';
import type { Fork, RunnerCapabilities } from '@chat-explorer/shared/types.js';
import { toActionRequest, type ActionRequestRow } from '../db/rows.js';
import { StoreError } from './errors.js';
import { newId } from './ids.js';
import type { EventBus } from './event-bus.js';
import type { RunStore } from './runs.js';
import type { ChatStore } from './store.js';

const requestIdPrefix = 'req_';
const hourMs = 60 * 60 * 1000;
// Long texts in what goes back to Claude are cut; the card shows them whole.
const outcomeTextLength = 300;

const cut = (text: string) =>
  text.length > outcomeTextLength ? `${text.slice(0, outcomeTextLength - 1)}…` : text;

const notFound = (what: string) => new StoreError('not_found', `${what} not found.`);

const describeTarget = (target: { kind: 'fork' | 'group'; id: string }) =>
  `${target.kind === 'fork' ? 'Fork' : 'Note group'} ${target.id}`;

export interface RequestResult {
  requestId: string;
  itemId: string;
  status: 'waiting for approval' | 'done' | 'failed' | 'starts when this turn ends';
  // What a waiting request will create, so later requests can name it.
  forkId?: string;
  groupId?: string;
  resultId?: string | null;
  detail?: string | null;
  result?: unknown;
}

// The request store of a daemon: ceilings from the runner's last capabilities report. It keeps
// nothing in memory between calls, so the main port and the tools port may each have one.
export const requestStoreFor = (chats: ChatStore, runs: RunStore) =>
  new RequestStore(chats, () => runs.lastCapabilities()?.capabilities ?? null);

// Runs the deferred cards of a fork once its turn ends. Every way a turn ends updates the fork's
// run; the cards run after the change that published it is done.
export function runDeferredOnTurnEnd(bus: EventBus, requests: RequestStore) {
  return bus.subscribe((_explorationId, event) => {
    if (event.type !== 'fork-run.updated') return;
    const { forkId } = event.run;
    queueMicrotask(() => requests.runDeferred(forkId));
  });
}

// What Claude asked to do, kept as cards for the user to approve. Approving runs the stored,
// edited version; Claude has no part in it after asking, and learns the outcome from the card's
// record on its next turn.
export class RequestStore {
  // What the last item run returned, for an autonomous run's result.
  private lastValue: unknown;

  constructor(
    private readonly chats: ChatStore,
    private readonly capabilities: () => RunnerCapabilities | null = () => null,
  ) {}

  private get db() {
    return this.chats.database;
  }

  private now() {
    return this.chats.clock();
  }

  get(requestId: string): ActionRequest {
    return toActionRequest(this.requireRow(requestId));
  }

  list(explorationId: string): ActionRequest[] {
    return this.db
      .all<ActionRequestRow>(
        'SELECT * FROM action_requests WHERE exploration_id = ? ORDER BY created_at, rowid',
        explorationId,
      )
      .map(toActionRequest);
  }

  // Claude's index of a chat's cards, newest first; forkId keeps it to the cards shown in one fork.
  summaries(
    explorationId: string,
    filter: { status?: RequestStatus | undefined; forkId?: string | undefined; limit: number },
  ): { requests: RequestSummary[]; more: number } {
    const matching = this.list(explorationId)
      .filter((request) => !filter.status || request.status === filter.status)
      .filter((request) => !filter.forkId || request.forkId === filter.forkId)
      .reverse();
    return {
      requests: matching.slice(0, filter.limit).map((request) => ({
        id: request.id,
        forkId: request.forkId,
        requestedBy: request.requestedBy,
        status: request.status,
        decidedBy: request.decidedBy,
        createdAt: request.createdAt,
        decidedAt: request.decidedAt,
        items: request.items.map((item) => ({
          id: item.id,
          description: describeAction(item.final ?? item.original),
          outcome: item.outcome,
        })),
      })),
      more: Math.max(0, matching.length - filter.limit),
    };
  }

  // Whole cards for Claude. A card of another chat, or of a fork outside forkId, looks like none.
  readMany(explorationId: string, requestIds: string[], forkId?: string): RequestRead[] {
    return requestIds.map((requestId) => {
      const row = this.db.get<ActionRequestRow>(
        'SELECT * FROM action_requests WHERE id = ?',
        requestId,
      );
      const request = row ? toActionRequest(row) : null;
      if (
        !request ||
        request.explorationId !== explorationId ||
        (forkId && request.forkId !== forkId)
      ) {
        throw notFound(`Request ${requestId}`);
      }
      const { draft: _draft, ...read } = request;
      return read;
    });
  }

  // Adds an action to the card Claude is filling in this turn, or starts a new card. Nothing runs.
  request(forkId: string, requestedBy: RequestOrigin, asked: RequestAction): RequestResult {
    const fork = this.chats.fork(forkId);
    const action = this.withBranchPoint(fork, asked);
    // An action on a fork or group a waiting card will create can't run before that card: it
    // joins it, so it runs after it on approval and goes with it on rejection. A card of another
    // fork's conversation keeps its own items, and this one waits on a card of its own.
    const promiser = this.waitingPromiser(fork.explorationId, targetOf(action));
    this.validate(fork.explorationId, forkId, action, promiser);
    // A fork with no answer to start after, while no turn is running to write one, waits on a card:
    // the Autonomous setting can't start it.
    const asking = { fork_id: fork.id, after_message_id: fork.tipMessageId };
    if (
      !promiser &&
      this.isAutonomous(fork, action) &&
      !this.noAnswerToStartAfter(asking, action)
    ) {
      return this.runAutonomously(fork, requestedBy, action);
    }
    const item = this.newItem(fork.explorationId, action);
    const now = this.now();
    const request = this.db.transaction(() => {
      const open =
        promiser?.fork_id === forkId && promiser.status === 'waiting'
          ? promiser
          : this.db.get<ActionRequestRow>(
              `SELECT * FROM action_requests
               WHERE fork_id = ? AND status = 'waiting' AND requested_by = ?
                 AND after_message_id IS ?
               ORDER BY created_at DESC, rowid DESC LIMIT 1`,
              forkId,
              requestedBy,
              fork.tipMessageId,
            );
      if (open) {
        const items = [...(JSON.parse(open.items) as RequestItem[]), item];
        this.db.run(
          'UPDATE action_requests SET items = ?, updated_at = ? WHERE id = ?',
          JSON.stringify(items),
          now,
          open.id,
        );
        this.promise(fork.explorationId, open.id, item);
        return { id: open.id, created: false };
      }
      const id = `${requestIdPrefix}${newId()}`;
      this.db.run(
        `INSERT INTO action_requests (id, exploration_id, fork_id, after_message_id, requested_by,
           items, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        fork.explorationId,
        forkId,
        fork.tipMessageId,
        requestedBy,
        JSON.stringify([item]),
        now,
        now,
      );
      this.promise(fork.explorationId, id, item);
      return { id, created: true };
    });
    const saved = this.get(request.id);
    this.chats.eventBus.publish(saved.explorationId, {
      type: request.created ? 'request.created' : 'request.updated',
      request: saved,
    });
    const made = createdBy(action);
    return {
      requestId: request.id,
      itemId: item.id,
      status: 'waiting for approval',
      ...(made?.kind === 'fork' && { forkId: made.id }),
      ...(made?.kind === 'group' && { groupId: made.id }),
      ...(promiser && {
        detail: `It waits for request ${promiser.id}, which creates ${targetOf(action)!.id}.`,
      }),
    };
  }

  // A new item, with where things stood on the board before a board action.
  private newItem(explorationId: string, action: RequestAction): RequestItem {
    const before = action.kind === 'board' ? this.boardBefore(explorationId, action) : null;
    return {
      id: newId(),
      original: action,
      final: null,
      outcome: null,
      detail: null,
      resultId: null,
      ...(before && { before }),
    };
  }

  // Null for a new column, or when the fork or column named isn't on the board: the action then
  // fails when it runs. A fork's place counts the forks the board shows, not the archived ones.
  private boardBefore(
    explorationId: string,
    action: Extract<RequestAction, { kind: 'board' }>,
  ): BoardBefore | null {
    const { input } = action;
    const board = this.chats.boardOverview(explorationId);
    const columnNamed = (reference: string | null | undefined) =>
      board.columns.find((column) => column.id === reference) ??
      board.columns.find((column) => column.name === reference);
    const named = columnNamed(input.column);
    const column = named && { id: named.id, name: named.name };
    switch (input.action) {
      case 'add_column':
        return null;
      case 'rename_column':
        return column ? { action: 'rename_column', column } : null;
      case 'delete_column':
        return column
          ? { action: 'delete_column', column, forkIds: named.forks.map((fork) => fork.id) }
          : null;
      case 'move_column':
        return column
          ? { action: 'move_column', column, place: board.columns.indexOf(named) + 1 }
          : null;
      case 'move_fork': {
        const lanes = [
          ...board.columns.map((each) => ({
            column: { id: each.id, name: each.name },
            forks: each.forks,
          })),
          { column: null, forks: board.ungrouped },
        ];
        for (const lane of lanes) {
          const shown = lane.forks.filter((fork) => !fork.archived || fork.id === input.forkId);
          const at = shown.findIndex((fork) => fork.id === input.forkId);
          if (at !== -1) {
            return {
              action: 'move_fork',
              forkId: shown[at]!.id,
              column: lane.column,
              place: at + 1,
            };
          }
        }
        return null;
      }
    }
  }

  // A new fork branches from the fork that asked unless Claude names another. The branch point in
  // another fork is fixed now. In the fork that asked it is the answer of the turn that asks, which
  // isn't written yet, so it is found when the fork starts.
  private withBranchPoint(requester: Fork, action: RequestAction): RequestAction {
    if (action.kind !== 'fork') return action;
    const parentForkId = action.parentForkId ?? requester.id;
    this.checkBranchPoint(requester.explorationId, { ...action, parentForkId });
    const baseMessageId =
      action.baseMessageId ??
      (parentForkId === requester.id ? null : this.chats.forkBase(parentForkId, null));
    return { ...action, parentForkId, baseMessageId };
  }

  // The fork a new fork branches from is a live fork of this chat, and its base message is on
  // that fork's path.
  private checkBranchPoint(
    explorationId: string,
    action: Extract<RequestAction, { kind: 'fork' }>,
  ) {
    if (action.parentForkId === undefined) return;
    const pending = this.waitingPromiser(explorationId, { kind: 'fork', id: action.parentForkId });
    if (pending) {
      throw new StoreError(
        'invalid',
        `Fork ${action.parentForkId} waits for request ${pending.id}. Ask to branch from it once that request is approved.`,
      );
    }
    const parent = this.requireFork(explorationId, action.parentForkId);
    if (parent.archivedAt !== null) {
      throw new StoreError(
        'archived',
        `Fork ${parent.id} is archived. Restore it to fork from it.`,
      );
    }
    this.chats.forkBase(parent.id, action.baseMessageId ?? null);
  }

  // The waiting request that will create the fork or group an action works on, while it doesn't
  // exist yet.
  private waitingPromiser(
    explorationId: string,
    target: { kind: 'fork' | 'group'; id: string } | null,
  ) {
    if (!target || this.exists(explorationId, target)) return null;
    return (
      this.db.get<ActionRequestRow>(
        `SELECT action_requests.* FROM request_promises
         JOIN action_requests ON action_requests.id = request_promises.request_id
         WHERE request_promises.id = ? AND request_promises.exploration_id = ?
           AND (action_requests.status = 'waiting' OR action_requests.deferred = 1)`,
        target.id,
        explorationId,
      ) ?? null
    );
  }

  // A new fork under the asking fork, at the answer of the turn that asked, when the asking fork
  // has no answer at all and no turn is running to write one, as after a first turn that ended
  // without answering: the only message to start after would be the user's unanswered question,
  // which belongs to the asking fork. While the turn runs, the card waits for it instead.
  private noAnswerToStartAfter(
    row: Pick<ActionRequestRow, 'fork_id' | 'after_message_id'>,
    action: RequestAction,
  ) {
    return (
      action.kind === 'fork' &&
      (action.parentForkId ?? row.fork_id) === row.fork_id &&
      !action.baseMessageId &&
      this.chats.turnAnswer(row.fork_id, row.after_message_id) === null &&
      !this.turnRunning(row)
    );
  }

  // A new fork under the asking fork, at the answer of the turn that asked, while that turn is
  // still running: starting it now would miss its answer, or the rest of it.
  private waitsForTurn(row: ActionRequestRow, actions: RequestAction[]) {
    const underAskingTurn = actions.some(
      (action) =>
        action.kind === 'fork' &&
        (action.parentForkId ?? row.fork_id) === row.fork_id &&
        !action.baseMessageId,
    );
    return underAskingTurn && this.turnRunning(row);
  }

  // The turn that asked hasn't ended: the run still holds the asking fork, and hasn't marked the
  // question that turn answers as handled. An answer posted in parts doesn't end it: the turn's
  // finish does, which moves the run's input cursor, or a stop, a failure or a cut-off.
  private turnRunning(row: Pick<ActionRequestRow, 'fork_id' | 'after_message_id'>) {
    const run = this.db.get<{ cursor: number | null }>(
      `SELECT (SELECT rowid FROM messages WHERE id = fork_runs.input_cursor) AS cursor
       FROM fork_runs
       WHERE fork_id = ? AND lease_id IS NOT NULL AND status NOT IN ('idle', 'failed')`,
      row.fork_id,
    );
    if (!run) return false;
    const question = this.chats.turnQuestion(row.fork_id, row.after_message_id);
    if (!question) return false;
    const asked = this.db.get<{ rowid: number }>(
      'SELECT rowid FROM messages WHERE id = ?',
      question,
    );
    return run.cursor === null || (asked !== undefined && run.cursor < asked.rowid);
  }

  // Runs the approved cards whose turn has ended, of one fork or of all. Called when a fork's run
  // changes, when the daemon starts, and now and then in case an event was missed.
  runDeferred(forkId?: string) {
    const rows = this.db.all<ActionRequestRow>(
      `SELECT * FROM action_requests WHERE deferred = 1 AND (? IS NULL OR fork_id = ?)
       ORDER BY decided_at, rowid`,
      forkId ?? null,
      forkId ?? null,
    );
    for (const row of rows) {
      const items = JSON.parse(row.items) as RequestItem[];
      try {
        if (this.turnRunning(row)) continue;
        // The items, their outcomes and the end of the wait commit together, or not at all.
        this.db.transaction(() => {
          const decided = this.run(
            row,
            items.map((item) => ({
              item,
              final: item.final ?? item.original,
              selected: item.outcome !== 'unticked',
            })),
          );
          this.db.run(
            'UPDATE action_requests SET items = ?, deferred = 0, updated_at = ? WHERE id = ?',
            JSON.stringify(decided),
            this.now(),
            row.id,
          );
        });
      } catch (error) {
        // Nothing of the card ran. It says so rather than waiting for ever, and the other cards and
        // the daemon go on.
        console.error(`Request ${row.id} could not run:`, error);
        const reason = error instanceof Error ? error.message : String(error);
        this.db.run(
          'UPDATE action_requests SET items = ?, deferred = 0, updated_at = ? WHERE id = ?',
          JSON.stringify(
            items.map((item) =>
              item.outcome === 'unticked'
                ? item
                : { ...item, outcome: 'failed', detail: `The card could not run: ${reason}` },
            ),
          ),
          this.now(),
          row.id,
        );
      }
      this.publishUpdate(row.id);
    }
  }

  // A fork or group a request promised and that doesn't exist, while no waiting card will create
  // it any more.
  private neverCreated(explorationId: string, target: { kind: 'fork' | 'group'; id: string }) {
    return !this.exists(explorationId, target) && this.isReserved(explorationId, target.id);
  }

  // The fork's Autonomous setting covers the action's area, and new forks are under the hourly cap.
  private isAutonomous(fork: Fork, action: RequestAction) {
    const area = autonomousAreaOf(action);
    if (!area || !fork.autonomous.includes(area)) return false;
    // Only new forks have the cap: archiving and restoring can be undone, so they have none.
    if (action.kind !== 'fork') return true;
    const cap = this.capabilities()?.autonomousForksPerHour ?? defaultAutonomousForksPerHour;
    return this.autonomousForksSince(fork.explorationId, this.now() - hourMs) < cap;
  }

  private autonomousForksSince(explorationId: string, since: number) {
    return this.db
      .all<ActionRequestRow>(
        `SELECT * FROM action_requests
         WHERE exploration_id = ? AND decided_by = 'autonomous' AND decided_at >= ?`,
        explorationId,
        since,
      )
      .flatMap((row) => JSON.parse(row.items) as RequestItem[])
      .filter(
        (item) =>
          item.original.kind === 'fork' && (item.outcome === 'done' || item.outcome === null),
      ).length;
  }

  // Runs at once, logged as a request the autonomous setting decided. Claude hears the outcome in
  // the tool's result, so it counts as reported.
  private runAutonomously(fork: Fork, requestedBy: RequestOrigin, action: RequestAction) {
    const now = this.now();
    const id = `${requestIdPrefix}${newId()}`;
    const item = this.newItem(fork.explorationId, action);
    this.db.run(
      `INSERT INTO action_requests (id, exploration_id, fork_id, after_message_id, requested_by,
         items, reported_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      fork.explorationId,
      fork.id,
      fork.tipMessageId,
      requestedBy,
      JSON.stringify([item]),
      now,
      now,
      now,
    );
    this.promise(fork.explorationId, id, item);
    const row = this.requireRow(id);
    if (this.waitsForTurn(row, [action])) {
      const now = this.now();
      this.db.run(
        `UPDATE action_requests SET items = ?, status = 'approved', decided_by = 'autonomous',
           decided_at = ?, deferred = 1, reported_at = NULL, updated_at = ? WHERE id = ?`,
        JSON.stringify([{ ...item, final: action }]),
        now,
        now,
        id,
      );
      const saved = this.get(id);
      this.chats.eventBus.publish(saved.explorationId, { type: 'request.created', request: saved });
      return {
        requestId: id,
        itemId: item.id,
        status: 'starts when this turn ends' as const,
        ...(action.kind === 'fork' && { forkId: action.forkId }),
      };
    }
    this.lastValue = undefined;
    const [decided] = this.run(row, [{ item, final: action, selected: true }]);
    this.save(id, [decided!], { status: 'approved', decidedBy: 'autonomous', reason: null, now });
    const saved = this.get(id);
    this.chats.eventBus.publish(saved.explorationId, { type: 'request.created', request: saved });
    return {
      requestId: id,
      itemId: item.id,
      status: decided!.outcome === 'done' ? ('done' as const) : ('failed' as const),
      resultId: decided!.resultId,
      detail: decided!.detail,
      // What the store answered, as the tool gave it before it became a request.
      ...(decided!.outcome === 'done' && { result: this.lastValue }),
    };
  }

  // Saves the user's edits on a waiting card, whole; the last save wins. Edits are checked as on
  // Approve, so a draft never holds what Approve would refuse.
  saveDraft(requestId: string, draft: Omit<RequestDraft, 'savedAt'>): ActionRequest {
    const row = this.requireRow(requestId);
    if (row.status !== 'waiting') {
      throw new StoreError('already_decided', `Request ${requestId} was already decided.`);
    }
    const items = JSON.parse(row.items) as RequestItem[];
    for (const entry of draft.items) {
      const item = items.find((each) => each.id === entry.id);
      if (!item) throw new StoreError('invalid', `Request ${requestId} has no item ${entry.id}.`);
      this.checkEdit(row.exploration_id, item.original, entry.action, entry.selected);
    }
    const now = this.now();
    this.db.run(
      'UPDATE action_requests SET draft = ?, updated_at = ? WHERE id = ?',
      JSON.stringify({ ...draft, savedAt: now }),
      now,
      requestId,
    );
    return this.publishUpdate(requestId);
  }

  // The user's decision. Approving runs the ticked items in order, with the user's edits; an item
  // aimed at a fork or group another item was to create runs only once that one did.
  decide(requestId: string, decision: RequestDecision): ActionRequest {
    const row = this.requireRow(requestId);
    if (row.status !== 'waiting') {
      throw new StoreError('already_decided', `Request ${requestId} was already decided.`);
    }
    const items = JSON.parse(row.items) as RequestItem[];
    // What the page sends with Approve, or else the saved draft.
    const draft = row.draft === null ? null : (JSON.parse(row.draft) as RequestDraft);
    const choices = new Map(
      (decision.items ?? draft?.items ?? []).map((choice) => [choice.id, choice]),
    );
    for (const id of choices.keys()) {
      if (!items.some((item) => item.id === id)) {
        throw new StoreError('invalid', `Request ${requestId} has no item ${id}.`);
      }
    }
    // An item can join a waiting card later, when it acts on what the card creates. An approval
    // sent from a page that hadn't shown it yet must not approve it unseen.
    if (decision.decision === 'approve' && decision.items) {
      const missing = items.filter((item) => !choices.has(item.id));
      if (missing.length > 0) {
        throw new StoreError('invalid', 'The card changed: look at it again before approving.');
      }
    }
    const now = this.now();
    if (decision.decision === 'reject') {
      const rejected = items.map((item) => ({ ...item, outcome: 'rejected' as const }));
      this.save(row.id, rejected, {
        status: 'rejected',
        decidedBy: 'user',
        reason: (decision.reason ?? draft?.reason)?.trim() || null,
        now,
      });
      return this.publishUpdate(row.id);
    }
    // Edits are checked before anything runs, so a bad edit changes nothing.
    const planned = items.map((item) => {
      const choice = choices.get(item.id);
      const final = choice?.action ?? item.original;
      const selected = choice?.selected ?? true;
      this.checkEdit(row.exploration_id, item.original, final, selected);
      return { item, final, selected };
    });
    if (!planned.some((entry) => entry.selected)) {
      throw new StoreError('invalid', 'Tick at least one item to approve, or reject the request.');
    }
    if (planned.some((entry) => entry.selected && this.noAnswerToStartAfter(row, entry.final))) {
      throw new StoreError(
        'invalid',
        "Claude hasn't answered in this fork yet, so the new fork has no answer to start after. Approve it once the answer is there, or pick a message to start after.",
      );
    }
    // An item on a fork or group another waiting card creates has to wait for that card.
    for (const entry of planned) {
      if (!entry.selected) continue;
      const target = targetOf(entry.final);
      if (!target) continue;
      const promiser = this.waitingPromiser(row.exploration_id, target);
      if (promiser && promiser.id !== row.id) {
        throw new StoreError(
          'invalid',
          promiser.deferred === 1
            ? `${describeTarget(target)} starts when the turn that asked for it ends. Approve this card after that.`
            : `Decide request ${promiser.id} first: it creates ${target.id}, which this card works on.`,
        );
      }
      if (!promiser && this.neverCreated(row.exploration_id, target)) {
        throw new StoreError(
          'invalid',
          `${describeTarget(target)} was never created: the request for it was rejected or didn't run. Untick the item that works on it.`,
        );
      }
    }
    // An area may be allowed only for a ticked item the setting can cover: never for coding,
    // hosts, registries, credentials or a model.
    const allowable = allowableAreas(
      planned.filter((entry) => entry.selected).map((entry) => entry.final),
    );
    const allowed = [
      ...new Set(decision.allowAreas ?? (decision.items ? [] : (draft?.allowAreas ?? []))),
    ];
    for (const area of allowed) {
      if (!allowable.includes(area)) {
        throw new StoreError(
          'invalid',
          `No ticked item of this card is one the setting can allow without asking: ${area}.`,
        );
      }
    }
    if (
      this.waitsForTurn(
        row,
        planned.filter((entry) => entry.selected).map((entry) => entry.final),
      )
    ) {
      const approved = planned.map(({ item, final, selected }) => ({
        ...item,
        final,
        ...(!selected && { outcome: 'unticked' as const }),
      }));
      this.save(row.id, approved, { status: 'approved', decidedBy: 'user', reason: null, now });
      this.db.run('UPDATE action_requests SET deferred = 1 WHERE id = ?', row.id);
    } else {
      const decided = this.run(row, planned);
      this.save(row.id, decided, { status: 'approved', decidedBy: 'user', reason: null, now });
    }
    if (allowed.length > 0) {
      const fork = this.chats.fork(row.fork_id);
      this.chats.setForkAutonomous(fork.id, [...new Set([...fork.autonomous, ...allowed])]);
      this.db.run(
        'UPDATE action_requests SET allowed_areas = ? WHERE id = ?',
        JSON.stringify(allowed),
        row.id,
      );
    }
    return this.publishUpdate(row.id);
  }

  // Requests decided since Claude last heard, as one block to put before its next message; null
  // when there are none. They count as heard from then on.
  takeOutcomes(forkId: string): string | null {
    const rows = this.db.all<ActionRequestRow>(
      `SELECT * FROM action_requests
       WHERE fork_id = ? AND status != 'waiting' AND deferred = 0 AND reported_at IS NULL
       ORDER BY decided_at, rowid`,
      forkId,
    );
    if (rows.length === 0) return null;
    const now = this.now();
    for (const row of rows) {
      this.db.run('UPDATE action_requests SET reported_at = ? WHERE id = ?', now, row.id);
    }
    return [
      'The user decided on your requests:',
      ...rows.map((row) => outcomeText(toActionRequest(row))),
    ].join('\n');
  }

  // A new session's history has every decided request, so none is left to report.
  markReported(forkId: string) {
    this.db.run(
      `UPDATE action_requests SET reported_at = ?
       WHERE fork_id = ? AND status != 'waiting' AND deferred = 0 AND reported_at IS NULL`,
      this.now(),
      forkId,
    );
  }

  // The fork's requests as Claude sees them in a new session's history, after their message.
  historyRecords(forkId: string): { afterMessageId: string | null; text: string }[] {
    return this.db
      .all<ActionRequestRow>(
        'SELECT * FROM action_requests WHERE fork_id = ? ORDER BY created_at, rowid',
        forkId,
      )
      .map((row) => ({
        afterMessageId: row.after_message_id,
        text: outcomeText(toActionRequest(row)),
      }));
  }

  private run(
    row: ActionRequestRow,
    planned: { item: RequestItem; final: RequestAction; selected: boolean }[],
  ) {
    const done = new Set<string>();
    return planned.map(({ item, final, selected }): RequestItem => {
      const decided = { ...item, final };
      if (!selected) return { ...decided, outcome: 'unticked' };
      const blocked = this.blockedBy(row, final, done);
      if (blocked) return { ...decided, outcome: 'skipped', detail: blocked };
      try {
        const { resultId, value } = this.execute(row, final);
        this.lastValue = value;
        const made = createdBy(final);
        if (made) done.add(made.id);
        return { ...decided, outcome: 'done', resultId };
      } catch (error) {
        if (!(error instanceof StoreError)) throw error;
        return { ...decided, outcome: 'failed', detail: error.message };
      }
    });
  }

  // An item aimed at a fork or group that doesn't exist, which an item of a request was to create
  // and didn't, is not run.
  private blockedBy(row: ActionRequestRow, action: RequestAction, done: Set<string>) {
    const target = targetOf(action);
    if (!target || done.has(target.id) || this.exists(row.exploration_id, target)) return null;
    if (!this.isReserved(row.exploration_id, target.id)) return null;
    return target.kind === 'fork'
      ? "Not run: its fork wasn't created."
      : "Not run: its note group wasn't created.";
  }

  // Runs an action; what it made, and what the store answered, for an autonomous run's result.
  private execute(
    row: ActionRequestRow,
    action: RequestAction,
  ): { resultId: string | null; value: unknown } {
    const explorationId = row.exploration_id;
    const chats = this.chats;
    switch (action.kind) {
      case 'fork': {
        this.checkCeilings(action);
        const parentForkId = action.parentForkId ?? row.fork_id;
        // Reached by a card held for a turn that then ended without any answer.
        if (this.noAnswerToStartAfter(row, action)) {
          throw new StoreError(
            'invalid',
            "Claude's turn ended without an answer, so the fork wasn't started. Ask for it again.",
          );
        }
        const fork = chats.startFork({
          forkId: action.forkId,
          parentForkId,
          baseMessageId:
            action.baseMessageId ??
            (parentForkId === row.fork_id
              ? chats.turnAnswer(row.fork_id, row.after_message_id)
              : null),
          title: action.title,
          brief: action.brief,
          awareness: action.awareness,
          coding: action.coding,
          model: action.model,
          network: {
            hosts: action.hosts,
            registries: action.registries,
            credentials: action.credentials,
          },
          briefInstructions: action.briefInstructions ?? '',
        });
        return { resultId: fork.id, value: { forkId: fork.id } };
      }
      case 'message': {
        this.requireFork(explorationId, action.forkId);
        const message = chats.addSupervisorMessage(action.forkId, action.text);
        return { resultId: message.id, value: { messageId: message.id } };
      }
      case 'fork_settings': {
        const fork = this.requireFork(explorationId, action.forkId);
        const {
          title,
          awareness,
          coding,
          model,
          hosts,
          registries,
          credentials,
          briefInstructions,
        } = action.changes;
        this.checkCeilings({ coding, hosts, credentials });
        if (title !== undefined) chats.updateForkSummary({ forkId: fork.id, summary: title });
        if (awareness !== undefined) chats.setForkAwareness(fork.id, awareness);
        if (coding !== undefined) chats.setForkCoding(fork.id, coding);
        if (model !== undefined) chats.setForkModel(fork.id, model);
        if (briefInstructions !== undefined) {
          chats.setForkBriefInstructions(fork.id, briefInstructions);
        }
        if (hosts !== undefined || registries !== undefined || credentials !== undefined) {
          const network = chats.fork(fork.id).network;
          chats.setForkNetwork(fork.id, {
            hosts: hosts ?? network.hosts,
            registries: registries ?? network.registries,
            credentials: credentials ?? network.credentials,
          });
        }
        return { resultId: fork.id, value: chats.fork(fork.id) };
      }
      case 'fork_archive': {
        const fork = this.requireFork(explorationId, action.forkId);
        // Already as asked: nothing to do, and an archived fork keeps the time it was archived.
        if ((fork.archivedAt !== null) === action.archived)
          return { resultId: fork.id, value: fork };
        const changed = action.archived ? chats.archiveFork(fork.id) : chats.unarchiveFork(fork.id);
        return { resultId: changed.id, value: changed };
      }
      case 'note_group': {
        const group = chats.createNoteGroup(explorationId, {
          id: action.groupId,
          name: action.name,
          checklist: action.checklist,
        });
        return { resultId: group.id, value: group };
      }
      case 'notes': {
        const added = chats.addNotes({
          explorationId,
          groupId: action.groupId,
          notes: action.notes,
          sourceMessageId: action.sourceMessageId ?? undefined,
        });
        return { resultId: added.noteIds[0] ?? null, value: added };
      }
      case 'note_update': {
        this.requireNote(explorationId, action.noteId);
        const { kind: _kind, noteId, ...changes } = action;
        const defined = Object.fromEntries(
          Object.entries(changes).filter(([, value]) => value !== undefined),
        );
        const note = chats.updateNote(noteId, defined, 'claude');
        return { resultId: note.id, value: note };
      }
      case 'note_group_change': {
        this.requireNote(explorationId, action.noteId);
        this.requireGroup(explorationId, action.groupId);
        return {
          resultId: action.noteId,
          value: chats.changeNoteGroup(action.noteId, action.groupId),
        };
      }
      case 'note_category':
        this.requireGroup(explorationId, action.groupId);
        return {
          resultId: action.groupId,
          value: chats.renameNoteCategory(action.groupId, action.from, action.to),
        };
      case 'note_deletion':
        this.requireNote(explorationId, action.noteId);
        chats.deleteNote(action.noteId);
        return { resultId: null, value: { deleted: action.noteId } };
      case 'board':
        return {
          resultId: action.input.forkId ?? null,
          value: chats.arrangeBoard(explorationId, action.input),
        };
    }
  }

  // What Claude may ask for: things of its own chat, or that a waiting request will create.
  private validate(
    explorationId: string,
    requesterForkId: string,
    action: RequestAction,
    promiser: ActionRequestRow | null,
  ) {
    const target = targetOf(action);
    if (target && !promiser && !this.exists(explorationId, target)) {
      if (this.neverCreated(explorationId, target)) {
        throw new StoreError(
          'invalid',
          `${describeTarget(target)} was never created: the request for it was rejected or didn't run.`,
        );
      }
      throw notFound(describeTarget(target));
    }
    switch (action.kind) {
      case 'fork':
        if (!action.brief.trim()) throw new StoreError('invalid', 'The new fork needs a brief.');
        this.checkCeilings(action);
        break;
      case 'message':
        if (action.forkId === requesterForkId) {
          throw new StoreError('invalid', 'Messages go to another fork; answer in this one.');
        }
        if (!action.text.trim()) throw new StoreError('invalid', 'Write a message for the fork.');
        break;
      case 'fork_settings': {
        const { changes } = action;
        if (Object.values(changes).every((value) => value === undefined)) {
          throw new StoreError('invalid', 'Name at least one setting to change.');
        }
        if (changes.title !== undefined && !changes.title.trim()) {
          throw new StoreError('invalid', 'A fork title cannot be empty.');
        }
        this.checkCeilings(changes);
        break;
      }
      case 'fork_archive': {
        const isMainFork =
          this.exists(explorationId, { kind: 'fork', id: action.forkId }) &&
          this.chats.fork(action.forkId).parentForkId === null;
        if (action.archived && isMainFork) {
          throw new StoreError(
            'invalid',
            'The main fork cannot be archived. Archive the chat instead.',
          );
        }
        break;
      }
      case 'notes':
        if (action.notes.length === 0) throw new StoreError('invalid', 'Add at least one note.');
        if (action.notes.some((note) => !note.topic?.trim() && !note.description?.trim())) {
          throw new StoreError('invalid', 'Every note needs a topic or a description.');
        }
        break;
      case 'note_update':
      case 'note_group_change':
      case 'note_deletion':
        this.requireNote(explorationId, action.noteId);
        break;
      default:
        break;
    }
  }

  // The user may change values, not what the item is or the ids picked for what it creates.
  // The branch point of an unticked item isn't checked: it won't run, and its parent may have been
  // archived since Claude asked.
  private checkEdit(
    explorationId: string,
    original: RequestAction,
    final: RequestAction,
    selected: boolean,
  ) {
    if (final.kind !== original.kind) {
      throw new StoreError('invalid', 'An edit cannot change what kind of action an item is.');
    }
    const made = createdBy(original);
    if (made && createdBy(final)?.id !== made.id) {
      throw new StoreError('invalid', 'An edit cannot change the id of what an item creates.');
    }
    if (final.kind === 'fork') {
      if (!final.brief.trim()) throw new StoreError('invalid', 'The new fork needs a brief.');
      if (selected) this.checkBranchPoint(explorationId, final);
    }
  }

  // The runner's ceilings, from its last report: the runner checks every job again anyway.
  private checkCeilings(values: {
    coding?: boolean | undefined;
    hosts?: string[] | undefined;
    credentials?: string[] | undefined;
  }) {
    const hosts = values.hosts ?? [];
    if (hosts.length > maxAllowedHosts) {
      throw new StoreError('invalid', `A fork allows at most ${maxAllowedHosts} hosts.`);
    }
    for (const host of hosts) {
      if (!isHostPort(host)) {
        throw new StoreError('invalid', `${host} is not a host:port, such as github.com:443.`);
      }
    }
    const capabilities = this.capabilities();
    if (!capabilities) return;
    if (values.coding && !capabilities.coding) {
      throw new StoreError(
        'invalid',
        `Coding is off on this runner${capabilities.codingOff ? `: ${capabilities.codingOff}` : '.'}`,
      );
    }
    const allowed = capabilities.allowedHosts;
    for (const host of hosts) {
      if (allowed && !allowed.some((pattern) => matchesHostPattern(pattern, host))) {
        throw new StoreError('invalid', `${host} is beyond the hosts the runner allows.`);
      }
    }
    const names = new Set(capabilities.credentials.map((credential) => credential.name));
    for (const name of values.credentials ?? []) {
      if (!names.has(name)) {
        throw new StoreError('invalid', `The runner has no credential named ${name}.`);
      }
    }
  }

  private exists(explorationId: string, target: { kind: 'fork' | 'group'; id: string }) {
    const table = target.kind === 'fork' ? 'forks' : 'note_groups';
    return (
      this.db.get(
        `SELECT 1 FROM ${table} WHERE id = ? AND exploration_id = ?`,
        target.id,
        explorationId,
      ) !== undefined
    );
  }

  // Records the id of the fork or group an item will create, so later requests may name it.
  private promise(explorationId: string, requestId: string, item: RequestItem) {
    const made = createdBy(item.original);
    if (!made) return;
    this.db.run(
      `INSERT INTO request_promises (id, exploration_id, kind, request_id, item_id)
       VALUES (?, ?, ?, ?, ?)`,
      made.id,
      explorationId,
      made.kind,
      requestId,
      item.id,
    );
  }

  // An id a request of this chat picked for a fork or group it creates: one lookup by key.
  private isReserved(explorationId: string, id: string) {
    return (
      this.db.get(
        'SELECT 1 FROM request_promises WHERE id = ? AND exploration_id = ?',
        id,
        explorationId,
      ) !== undefined
    );
  }

  private requireFork(explorationId: string, forkId: string) {
    if (!this.exists(explorationId, { kind: 'fork', id: forkId })) throw notFound(`Fork ${forkId}`);
    return this.chats.fork(forkId);
  }

  private requireGroup(explorationId: string, groupId: string) {
    if (!this.exists(explorationId, { kind: 'group', id: groupId })) {
      throw notFound(`Note group ${groupId}`);
    }
  }

  private requireNote(explorationId: string, noteId: string) {
    const found = this.db.get(
      'SELECT 1 FROM notes WHERE id = ? AND exploration_id = ?',
      noteId,
      explorationId,
    );
    if (!found) throw notFound(`Note ${noteId}`);
  }

  private save(
    requestId: string,
    items: RequestItem[],
    decision: {
      status: 'approved' | 'rejected';
      decidedBy: 'user' | 'autonomous';
      reason: string | null;
      now: number;
    },
  ) {
    this.db.run(
      `UPDATE action_requests SET items = ?, status = ?, decided_by = ?, decided_at = ?, reason = ?,
         draft = NULL, updated_at = ? WHERE id = ?`,
      JSON.stringify(items),
      decision.status,
      decision.decidedBy,
      decision.now,
      decision.reason,
      decision.now,
      requestId,
    );
  }

  private publishUpdate(requestId: string) {
    const request = this.get(requestId);
    this.chats.eventBus.publish(request.explorationId, { type: 'request.updated', request });
    return request;
  }

  private requireRow(requestId: string) {
    const row = this.db.get<ActionRequestRow>(
      'SELECT * FROM action_requests WHERE id = ?',
      requestId,
    );
    if (!row) throw notFound(`Request ${requestId}`);
    return row;
  }
}

const outcomeLabels = {
  done: 'done',
  failed: 'failed',
  skipped: 'not run',
  unticked: 'not requested (unticked)',
  rejected: 'rejected',
} as const;

// A short record of a request and how it was decided, for Claude.
export function outcomeText(request: ActionRequest): string {
  // The autonomous setting doesn't approve: it runs the item, which may still fail or not run.
  const decided =
    request.status === 'waiting'
      ? 'waiting for the user'
      : request.deferred
        ? `${request.decidedBy === 'autonomous' ? 'allowed by the autonomous setting' : 'approved by the user'}; it runs when this turn ends, so the new fork starts after your answer`
        : request.decidedBy === 'autonomous'
          ? 'run by the autonomous setting'
          : `${request.status} by the user`;
  const allowed =
    request.allowedAreas.length > 0
      ? `. The user also allowed ${request.allowedAreas.map((area) => allowAreaNames[area]).join(', ')} without asking in this fork from now on`
      : '';
  const lines = [
    `- Request ${request.id}, ${decided}${request.reason ? `. Reason: ${cut(request.reason)}` : ''}${allowed}:`,
  ];
  for (const item of request.items) {
    const action = item.final ?? item.original;
    const outcome = item.outcome ? outcomeLabels[item.outcome] : 'waiting';
    const parts = [`  - ${describeAction(action)}: ${outcome}`];
    if (item.resultId && item.outcome === 'done') parts.push(` (${item.resultId})`);
    if (item.detail) parts.push(`. ${item.detail}`);
    const edited = editedFields(item.original, item.final);
    if (edited.length > 0) {
      const values = edited.map(
        (field) => `${field}: ${cut(JSON.stringify(fieldValue(action, field)) ?? 'left out')}`,
      );
      parts.push(`. The user edited it; now ${values.join('; ')}`);
    }
    lines.push(parts.join(''));
  }
  return lines.join('\n');
}

function fieldValue(action: RequestAction, field: string): unknown {
  if (action.kind === 'fork_settings') return (action.changes as Record<string, unknown>)[field];
  if (action.kind === 'board') return (action.input as unknown as Record<string, unknown>)[field];
  return (action as unknown as Record<string, unknown>)[field];
}
