import { timingSafeEqual } from 'node:crypto';
import { credentialNamePattern, credentialTypes } from '@chat-explorer/shared/network.js';
import {
  runnerIdHeader,
  runnerReplacedError,
  type RunContext,
  type RunInput,
} from '@chat-explorer/shared/protocol.js';
import type { Hono } from 'hono';
import { createMiddleware } from 'hono/factory';
import { z } from 'zod';
import type { EventBus } from '../store/event-bus.js';
import { buildRunContext } from '../store/run-context.js';
import { registerFactoryRoutes } from './factory-routes.js';
import { factoryStatusLine } from '@chat-explorer/shared/factory.js';
import type { RunStore } from '../store/runs.js';
import type { ChatStore } from '../store/store.js';
import type { RequestStore } from '../store/requests.js';
import { StartingBriefs } from '../store/starting-brief.js';
import { waitUntil } from '../store/wait-until.js';

export interface RunnerRoutesOptions {
  store: ChatStore;
  requests: RequestStore;
  runs: RunStore;
  bus: EventBus;
  machineToken: string;
}

const maxWaitMs = 60_000;
const waitBody = z.object({ waitMs: z.number().int().min(0).max(maxWaitMs).default(0) });
// A runner for one chat, such as a terminal session, claims only that chat's forks.
const claimBody = waitBody.extend({
  runnerId: z.string().min(1),
  explorationId: z.string().optional(),
});
const leaseBody = z.object({ leaseId: z.string() });
const contextBody = leaseBody.extend({ resume: z.boolean() });
const inputBody = leaseBody.extend({ ...waitBody.shape, after: z.string().optional() });
// `more`: messages handed to the engine after the turn began are still to be answered.
const finishBody = leaseBody.extend({
  upToMessageId: z.string(),
  more: z.boolean().optional(),
  askedBrief: z.boolean().optional(),
  sessionEntry: z.object({ sessionId: z.string().min(1), entryId: z.string().min(1) }).optional(),
});
const answerBody = leaseBody.extend({
  content: z.string().min(1),
  seenUpTo: z.string(),
  briefOnly: z.boolean().optional(),
});
const activityBody = leaseBody.extend({
  afterMessageId: z.string(),
  kind: z.enum(['tool', 'text', 'progress']),
  text: z.string().min(1),
});
const activityResultBody = leaseBody.extend({ text: z.string() });
const sessionBody = leaseBody.extend({ sessionId: z.string().min(1) });
const sessionUnusableBody = leaseBody.extend({ reason: z.string() });
const workspaceCopiedBody = leaseBody.extend({ error: z.string().max(10_000).nullable() });
const workspaceSizeBody = leaseBody.extend({ bytes: z.number().int().min(0) });
const briefWrittenBody = z.object({
  pointId: z.string(),
  text: z.string().max(100_000).nullable(),
});
const writtenBriefBody = leaseBody.extend(briefWrittenBody.shape);
const usageBody = leaseBody.extend({
  model: z.string().min(1),
  contextTokens: z.number().int().min(0),
  contextWindow: z.number().int().positive().nullable(),
  cacheLifetimeMs: z.number().int().positive().nullable().optional(),
});
const waitingBody = leaseBody.extend({ until: z.string() });
const backgroundTasksBody = leaseBody.extend({
  tasks: z.array(
    z.object({ id: z.string().min(1), command: z.string(), startedAt: z.number().int() }),
  ),
});
const waitingMemoryBody = leaseBody.extend({ reason: z.string().min(1) });
const hostList = z.array(z.string().max(300)).max(500);
const capabilitiesBody = z.object({
  capabilities: z.object({
    coding: z.boolean(),
    codingOff: z.string().nullable(),
    allowedHosts: hostList.nullable(),
    privateHosts: hostList,
    credentials: z
      .array(
        z.object({
          name: z.string().regex(credentialNamePattern),
          type: z.enum(credentialTypes),
          hosts: hostList,
        }),
      )
      .max(100),
    limits: z.object({
      memory: z.string(),
      cpus: z.number().positive().nullable(),
      processes: z.number().int().positive(),
      workspaceLimitGb: z.number().positive(),
    }),
    autonomousForksPerHour: z.number().int().min(0).optional(),
    sessionOperations: z
      .object({ available: z.boolean(), reason: z.string().nullable() })
      .optional(),
    configHash: z.string(),
  }),
});
const capacityBody = z.object({
  capacity: z
    .object({
      memory: z.string().min(1),
      availableBytes: z.number().int().nullable(),
      neededBytes: z.number().int().positive(),
      forkIds: z.array(z.string()),
    })
    .nullable(),
});
const failBody = leaseBody.extend({ reason: z.string() });
const topicBody = z.object({ topic: z.string().trim().min(1) });
const stoppedBody = leaseBody.extend({ upToMessageId: z.string().nullable() });

const sameSecret = (given: string, expected: string) => {
  const givenBytes = Buffer.from(given);
  const expectedBytes = Buffer.from(expected);
  return givenBytes.length === expectedBytes.length && timingSafeEqual(givenBytes, expectedBytes);
};

// What a runner calls: claim a fork that needs an answer, hold it with heartbeats, take its new
// messages, report back, and let it go. Every call carries the machine token.
export function registerRunnerRoutes(app: Hono, options: RunnerRoutesOptions) {
  const { store, runs, bus, machineToken } = options;
  const startingBriefs = new StartingBriefs(store, runs, bus);

  app.use(
    '/api/runner/*',
    createMiddleware(async (context, next) => {
      const token = context.req.header('authorization')?.replace(/^Bearer /, '') ?? '';
      if (!sameSecret(token, machineToken)) {
        return context.json({ error: 'unauthorized', message: 'Wrong runner token.' }, 401);
      }
      if (runs.isReplacedRunner(context.req.header(runnerIdHeader))) {
        return context.json(
          { error: runnerReplacedError, message: 'Another runner works for this daemon now.' },
          409,
        );
      }
      await next();
    }),
  );

  app.post('/api/runner/claim', async (context) => {
    const { runnerId, waitMs, explorationId } = claimBody.parse(await context.req.json());
    runs.runnerSeen();
    const lease = await waitUntil(
      bus,
      () => {
        const candidates = runs
          .claimable()
          .filter((fork) => !explorationId || fork.explorationId === explorationId);
        for (const { forkId } of candidates) {
          const claimed = runs.claim(forkId, runnerId);
          if (claimed) return claimed;
        }
        return null;
      },
      waitMs,
      context.req.raw.signal,
    );
    return context.json({ lease });
  });

  app.post('/api/runner/note-topics', async (context) => {
    const { waitMs } = waitBody.parse(await context.req.json());
    const notes = await waitUntil(
      bus,
      () => {
        const waiting = runs.notesNeedingTopic();
        return waiting.length > 0 ? waiting : null;
      },
      waitMs,
      context.req.raw.signal,
    );
    return context.json({ notes: notes ?? [] });
  });

  // Briefs the writer writes apart from any run, as for the fork a split took messages from.
  app.post('/api/runner/brief-writes', async (context) => {
    const { waitMs } = waitBody.parse(await context.req.json());
    const writes = await waitUntil(
      bus,
      () => {
        const taken = runs.takeBriefWrites();
        return taken.length > 0 ? taken : null;
      },
      waitMs,
      context.req.raw.signal,
    );
    return context.json({ writes: writes ?? [] });
  });

  app.post('/api/runner/brief-writes/:forkId', async (context) => {
    const { pointId, text } = briefWrittenBody.parse(await context.req.json());
    runs.briefWritten(context.req.param('forkId'), pointId, text);
    return context.json({ ok: true });
  });

  app.post('/api/runner/notes/:noteId/topic', async (context) => {
    const { topic } = topicBody.parse(await context.req.json());
    return context.json(runs.setNoteTopic(context.req.param('noteId'), topic));
  });

  app.post('/api/runner/forks/:forkId/heartbeat', async (context) => {
    const { leaseId } = leaseBody.parse(await context.req.json());
    return context.json(runs.heartbeat(context.req.param('forkId'), leaseId));
  });

  app.post('/api/runner/forks/:forkId/input', async (context) => {
    const forkId = context.req.param('forkId');
    const { leaseId, waitMs, after } = inputBody.parse(await context.req.json());
    // A stop the reader asked for ends the wait at once.
    const input = await waitUntil(
      bus,
      () => {
        if (runs.stopRequested(forkId, leaseId)) return { messages: [], stop: true };
        if (
          runs.restartRequested(leaseId) ||
          runs.owedToTerminal(forkId, leaseId) ||
          runs.owedToSessionCopy(forkId, leaseId)
        ) {
          return { messages: [], stop: false };
        }
        const pending = runs.pendingInput(forkId, leaseId, after);
        if (pending.length > 0) return { messages: pending, stop: false };
        // The reader's ask for a fresh Brief waits behind any message, whose turn writes one.
        return runs.hasBriefAsk(forkId) ? { messages: [], stop: false } : null;
      },
      waitMs,
      context.req.raw.signal,
    );
    const { coding, network } = store.fork(forkId);
    const model = store.forkModel(forkId);
    const factoryRun = runs.factory.activeRun(forkId);
    const workspaceReadOnly = factoryRun !== null;
    // A fork the terminal answers now goes back to it the way a restart lets a container go:
    // between turns, without the messages that wait. So does an idle one whose session another
    // fork waits to copy.
    const restart =
      runs.takeRestart(forkId, leaseId) ||
      runs.owedToTerminal(forkId, leaseId) ||
      runs.owedToSessionCopy(forkId, leaseId);
    if (!input) {
      return context.json<RunInput>({
        messages: [],
        others: null,
        briefReminder: null,
        stop: false,
        restart,
        coding,
        model,
        network,
        workspaceReadOnly,
        briefAsk: null,
      });
    }
    const briefAsk =
      input.messages.length === 0 && !input.stop ? runs.takeBriefAsk(forkId, leaseId) : null;
    // What happened elsewhere, and what the user decided on this fork's requests, go before the
    // next message. The missed updates come before `othersUpdate` moves what the engine heard on.
    const news =
      input.messages.length > 0
        ? [
            store.takeNotices(forkId),
            runs.missedUpdates(forkId, leaseId),
            runs.othersUpdate(forkId, leaseId),
            options.requests.takeOutcomes(forkId),
            runs.briefRulesUpdate(forkId, leaseId),
            factoryRun && factoryStatusLine(factoryRun),
          ]
        : [];
    const others = news.filter((part) => part !== null).join('\n\n') || null;
    const briefReminder = input.messages.length > 0 ? store.briefReminder(forkId) : null;
    return context.json<RunInput>({
      ...input,
      others,
      briefReminder,
      restart,
      coding,
      model,
      network,
      workspaceReadOnly,
      briefAsk,
    });
  });

  app.post('/api/runner/forks/:forkId/context', async (context) => {
    const forkId = context.req.param('forkId');
    const { leaseId, resume } = contextBody.parse(await context.req.json());
    const pendingIds = new Set(runs.pendingInput(forkId, leaseId).map((message) => message.id));
    const { parentForkId, baseMessageId } = store.fork(forkId);
    const step = (text: string) => () => {
      const tip = store.fork(forkId).tipMessageId;
      if (tip) runs.addActivity(forkId, leaseId, { afterMessageId: tip, kind: 'progress', text });
    };
    const waiting = {
      signal: context.req.raw.signal,
      onWait: step("Waiting for the parent fork's Brief"),
    };
    const needsStartingBrief =
      !resume && parentForkId && baseMessageId && store.forkBrief(forkId) === null;
    let startingBrief = needsStartingBrief
      ? await startingBriefs.asOf(parentForkId, baseMessageId, waiting)
      : null;
    if (needsStartingBrief && !startingBrief) {
      const writeBrief = await startingBriefs.toWrite(parentForkId, baseMessageId, waiting);
      if (writeBrief) {
        step("Writing the parent fork's Brief")();
        const { model, coding, network, systemPrompt } = buildRunContext(store, forkId, {
          resume: true,
          pendingIds,
        });
        return context.json<RunContext>({
          model,
          coding,
          network,
          systemPrompt,
          history: null,
          writeBrief,
          workspaceReadOnly: runs.factory.activeRun(forkId) !== null,
        });
      }
      // Another child's runner wrote it meanwhile, or the write failed.
      startingBrief = await startingBriefs.asOf(parentForkId, baseMessageId, waiting);
    }
    const runContext = buildRunContext(store, forkId, {
      resume,
      pendingIds,
      requests: options.requests,
      startingBrief,
    });
    // A new session's digest covers the other forks so far; a resumed one hears from now on.
    if (!resume) runs.markOthersSeen(forkId, leaseId);
    runs.markBriefRulesSeen(forkId, leaseId);
    const workspaceReadOnly = runs.factory.activeRun(forkId) !== null;
    // Its container starts from this context, so a factory run may claim once it has.
    if (workspaceReadOnly) runs.markWorkspaceReadOnly(forkId, leaseId);
    return context.json<RunContext>({ ...runContext, workspaceReadOnly });
  });

  app.post('/api/runner/forks/:forkId/written-brief', async (context) => {
    const forkId = context.req.param('forkId');
    const { leaseId, pointId, text } = writtenBriefBody.parse(await context.req.json());
    runs.checkLease(forkId, leaseId);
    const { parentForkId, baseMessageId } = store.fork(forkId);
    if (parentForkId && baseMessageId === pointId) {
      startingBriefs.written(parentForkId, pointId, text);
    }
    return context.json({ ok: true });
  });

  app.post('/api/runner/forks/:forkId/turn/start', async (context) => {
    const { leaseId } = leaseBody.parse(await context.req.json());
    runs.startTurn(context.req.param('forkId'), leaseId);
    return context.json({ ok: true });
  });

  app.post('/api/runner/forks/:forkId/turn/finish', async (context) => {
    const { leaseId, upToMessageId, ...turn } = finishBody.parse(await context.req.json());
    return context.json(runs.finishTurn(context.req.param('forkId'), leaseId, upToMessageId, turn));
  });

  app.post('/api/runner/forks/:forkId/answer', async (context) => {
    const { leaseId, content, seenUpTo, briefOnly } = answerBody.parse(await context.req.json());
    const answered = runs.finalAnswer(context.req.param('forkId'), leaseId, content, seenUpTo, {
      briefOnly,
    });
    return answered ? context.json(answered, 201) : context.json({ posted: false });
  });

  app.post('/api/runner/forks/:forkId/activity', async (context) => {
    const { leaseId, ...activity } = activityBody.parse(await context.req.json());
    return context.json(runs.addActivity(context.req.param('forkId'), leaseId, activity), 201);
  });

  app.post('/api/runner/forks/:forkId/activity/:activityId/result', async (context) => {
    const { leaseId, text } = activityResultBody.parse(await context.req.json());
    const { forkId, activityId } = context.req.param();
    return context.json(runs.recordActivityResult(forkId, leaseId, activityId, text));
  });

  app.post('/api/runner/forks/:forkId/session', async (context) => {
    const { leaseId, sessionId } = sessionBody.parse(await context.req.json());
    runs.recordSession(context.req.param('forkId'), leaseId, sessionId);
    return context.json({ ok: true });
  });

  app.post('/api/runner/forks/:forkId/session-unusable', async (context) => {
    const { leaseId, reason } = sessionUnusableBody.parse(await context.req.json());
    runs.dropSession(context.req.param('forkId'), leaseId, reason);
    return context.json({ ok: true });
  });

  app.post('/api/runner/forks/:forkId/workspace-copied', async (context) => {
    const { leaseId, error } = workspaceCopiedBody.parse(await context.req.json());
    return context.json(runs.workspaceCopied(context.req.param('forkId'), leaseId, error));
  });

  app.post('/api/runner/forks/:forkId/workspace-size', async (context) => {
    const { leaseId, bytes } = workspaceSizeBody.parse(await context.req.json());
    runs.recordWorkspaceSize(context.req.param('forkId'), leaseId, bytes);
    return context.json({ ok: true });
  });

  app.post('/api/runner/forks/:forkId/usage', async (context) => {
    const { leaseId, ...usage } = usageBody.parse(await context.req.json());
    runs.recordUsage(context.req.param('forkId'), leaseId, usage);
    return context.json({ ok: true });
  });

  app.post('/api/runner/forks/:forkId/background-tasks', async (context) => {
    const { leaseId, tasks } = backgroundTasksBody.parse(await context.req.json());
    return context.json({
      tasks: runs.setBackgroundTasks(context.req.param('forkId'), leaseId, tasks),
    });
  });

  app.post('/api/runner/forks/:forkId/waiting', async (context) => {
    const { leaseId, until } = waitingBody.parse(await context.req.json());
    runs.waitForUsageLimit(context.req.param('forkId'), leaseId, until);
    return context.json({ ok: true });
  });

  app.post('/api/runner/forks/:forkId/waiting-memory', async (context) => {
    const { leaseId, reason } = waitingMemoryBody.parse(await context.req.json());
    runs.waitForMemory(context.req.param('forkId'), leaseId, reason);
    return context.json({ ok: true });
  });

  app.post('/api/runner/capacity', async (context) => {
    const { capacity } = capacityBody.parse(await context.req.json());
    runs.saveRunnerReport('capacity', capacity);
    return context.json({ ok: true });
  });

  app.post('/api/runner/capabilities', async (context) => {
    const { capabilities } = capabilitiesBody.parse(await context.req.json());
    runs.saveRunnerReport('capabilities', capabilities);
    return context.json({ ok: true });
  });

  app.post('/api/runner/forks/:forkId/release', async (context) => {
    const { leaseId } = leaseBody.parse(await context.req.json());
    runs.release(context.req.param('forkId'), leaseId);
    return context.json({ ok: true });
  });

  app.post('/api/runner/forks/:forkId/stopped', async (context) => {
    const { leaseId, upToMessageId } = stoppedBody.parse(await context.req.json());
    runs.stopped(context.req.param('forkId'), leaseId, upToMessageId);
    return context.json({ ok: true });
  });

  app.post('/api/runner/forks/:forkId/fail', async (context) => {
    const { leaseId, reason } = failBody.parse(await context.req.json());
    runs.fail(context.req.param('forkId'), leaseId, reason);
    return context.json({ ok: true });
  });

  registerFactoryRoutes(app, runs.factory);
}
