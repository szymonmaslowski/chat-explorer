import {
  factoryPhaseOutcomes,
  factoryPhaseRoles,
  factoryStopReasons,
  findingAnswerStatuses,
  findingSeverities,
  transcriptEntryKinds,
  transcriptEntryMaxLength,
} from '@chat-explorer/shared/factory.js';
import type { Hono } from 'hono';
import { z } from 'zod';
import type { FactoryStore } from '../store/factory.js';

const maxWaitMs = 60_000;
const text = z.string().max(20_000);
const sha = z.string().regex(/^[0-9a-f]{40,64}$/);
const repoScan = z.object({
  path: z.string().max(1_000),
  head: sha.nullable(),
  base: sha.nullable(),
  branch: z.string().min(1).max(255).nullable(),
  clean: z.boolean(),
  uncommitted: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  remotes: z.array(z.string().max(1_000)).max(50),
});
const workspaceScan = z.object({
  snapshot: sha,
  repos: z.array(repoScan).max(500),
  removed: z.array(z.object({ path: z.string().max(1_000), head: sha.nullable() })).max(500),
  takenAt: z.number().int(),
});
const finding = z.object({
  id: z.string().min(1).max(100),
  path: z.string().max(1_000),
  startLine: z.number().int().nullable(),
  line: z.number().int().nullable(),
  severity: z.enum(findingSeverities),
  body: text,
  suggestion: text,
});
const builderReport = z.object({
  summary: text,
  checks: text,
  answers: z
    .array(
      z.object({
        findingId: z.string().max(100),
        status: z.enum(findingAnswerStatuses),
        note: text,
      }),
    )
    .max(200),
});
const reviewerReport = z.object({
  verdict: z.enum(['approved', 'changes_requested']),
  summary: text,
  previous: z
    .array(
      z.object({
        findingId: z.string().max(100),
        status: z.enum(['resolved', 'open']),
        note: text,
      }),
    )
    .max(200),
  findings: z.array(finding).max(200),
});
const factoryEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('start-scanned'), scan: workspaceScan }),
  z.object({ type: z.literal('built'), report: builderReport, scan: workspaceScan }),
  z.object({ type: z.literal('reviewed'), report: reviewerReport }),
  z.object({ type: z.literal('done-scanned'), scan: workspaceScan }),
  z.object({
    type: z.literal('stop'),
    reason: z.enum(factoryStopReasons),
    detail: text.optional(),
  }),
]);
const scanChange = z.object({
  path: z.string().max(1_000),
  ranges: z.array(z.tuple([z.number().int(), z.number().int()])).max(10_000),
  nameOnly: z.boolean(),
  untracked: z.boolean(),
});
const scanChanges = z.array(scanChange).max(1_000);
const phaseScan = z.object({
  repos: z
    .array(
      z.object({
        path: z.string().max(1_000),
        branch: z.string().min(1).max(255).nullable(),
        head: sha.nullable(),
        base: sha.nullable(),
        diffFrom: sha.nullable(),
        roundFrom: sha.nullable(),
        clean: z.boolean(),
        changes: scanChanges,
        moreChanges: z.number().int().min(0),
      }),
    )
    .max(500),
  outside: z.object({ changes: scanChanges, moreChanges: z.number().int().min(0) }),
  takenAt: z.number().int(),
});
const phaseStartBody = z.object({
  leaseId: z.string(),
  role: z.enum(factoryPhaseRoles),
  model: z.string().min(1).max(100),
  effort: z.string().max(100).nullable(),
  message: z.string().max(1_000_000),
  inputScan: phaseScan,
});
const phaseEndBody = z.object({
  leaseId: z.string(),
  outcome: z.enum(factoryPhaseOutcomes),
  failure: text.nullable(),
  exit: z
    .object({
      code: z.number().int().nullable(),
      stderrTail: z.string().max(4_000),
      outOfMemory: z.boolean(),
      signal: z.string().max(20).nullable(),
      memoryLimit: z.string().max(20).nullable(),
    })
    .nullable(),
  hostSlept: z.boolean(),
  report: z.union([builderReport, reviewerReport]).nullable(),
  afterScan: phaseScan.nullable(),
});
const phaseResumeBody = z.object({ leaseId: z.string(), reason: text });
const transcriptBody = z.object({
  leaseId: z.string(),
  entries: z
    .array(
      z.object({
        kind: z.enum(transcriptEntryKinds),
        toolName: z.string().max(200).nullable(),
        stepId: z.string().max(200).nullable(),
        text: z.string().max(transcriptEntryMaxLength),
        truncated: z.boolean(),
      }),
    )
    .max(500),
});
const transcriptQuery = z.object({
  after: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});
const claimBody = z.object({
  runnerId: z.string().min(1),
  waitMs: z.number().int().min(0).max(maxWaitMs).default(0),
});
const leaseBody = z.object({ leaseId: z.string() });
const sessionBody = leaseBody.extend({
  role: z.enum(factoryPhaseRoles),
  sessionId: z.string().uuid(),
});
const reportBody = leaseBody.extend({ event: factoryEvent });
const gateClaimBody = z.object({ waitMs: z.number().int().min(0).max(maxWaitMs).default(0) });
const verdictBody = z.object({
  verdict: z.discriminatedUnion('posted', [
    z.object({ posted: z.literal(true), sha, repository: z.string().max(200) }),
    z.object({ posted: z.literal(false), reason: text }),
  ]),
});

// The runner's side of factory runs and the review gate. They sit under /api/runner, so they need
// the machine token like every runner route.
export function registerFactoryRoutes(app: Hono, factory: FactoryStore) {
  app.post('/api/runner/factory/claim', async (context) => {
    const { runnerId, waitMs } = claimBody.parse(await context.req.json());
    const lease = await factory.waitFor(
      () => {
        for (const run of factory.claimable()) {
          const claimed = factory.claim(run.id, runnerId);
          if (claimed) return claimed;
        }
        return null;
      },
      waitMs,
      context.req.raw.signal,
    );
    return context.json({ lease });
  });

  app.post('/api/runner/factory/:runId/heartbeat', async (context) => {
    const { leaseId } = leaseBody.parse(await context.req.json());
    return context.json(factory.heartbeat(context.req.param('runId'), leaseId));
  });

  app.post('/api/runner/factory/:runId/release', async (context) => {
    const { leaseId } = leaseBody.parse(await context.req.json());
    factory.release(context.req.param('runId'), leaseId);
    return context.json({ ok: true });
  });

  app.post('/api/runner/factory/:runId/session', async (context) => {
    const { leaseId, role, sessionId } = sessionBody.parse(await context.req.json());
    factory.recordSession(context.req.param('runId'), leaseId, role, sessionId);
    return context.json({ ok: true });
  });

  app.post('/api/runner/factory/:runId/report', async (context) => {
    const { leaseId, event } = reportBody.parse(await context.req.json());
    return context.json({ run: factory.report(context.req.param('runId'), leaseId, event) });
  });

  app.post('/api/runner/factory/:runId/phases', async (context) => {
    const { leaseId, ...input } = phaseStartBody.parse(await context.req.json());
    return context.json(factory.startPhase(context.req.param('runId'), leaseId, input), 201);
  });

  app.post('/api/runner/factory/:runId/phases/:phaseId/end', async (context) => {
    const { leaseId, ...end } = phaseEndBody.parse(await context.req.json());
    const { runId, phaseId } = context.req.param();
    return context.json(factory.endPhase(runId, leaseId, phaseId, end));
  });

  app.post('/api/runner/factory/:runId/phases/:phaseId/resume', async (context) => {
    const { leaseId, reason } = phaseResumeBody.parse(await context.req.json());
    const { runId, phaseId } = context.req.param();
    return context.json(factory.resumePhase(runId, leaseId, phaseId, reason));
  });

  app.post('/api/runner/factory/:runId/phases/:phaseId/transcript', async (context) => {
    const { leaseId, entries } = transcriptBody.parse(await context.req.json());
    const { runId, phaseId } = context.req.param();
    return context.json(factory.addTranscript(runId, leaseId, phaseId, entries), 201);
  });

  app.post('/api/runner/gates/claim', async (context) => {
    const { waitMs } = gateClaimBody.parse(await context.req.json());
    const gate = await factory.waitFor(() => factory.claimGate(), waitMs, context.req.raw.signal);
    return context.json({ gate });
  });

  app.post('/api/runner/gates/:gateId/verdict', async (context) => {
    const { verdict } = verdictBody.parse(await context.req.json());
    factory.settleGate(context.req.param('gateId'), verdict);
    return context.json({ ok: true });
  });
}

// What the page reads of a fork's factory runs: its list of runs, one run with its phases, and a
// phase's transcript a page at a time, which it follows live through the chat's events. The
// chat's active runs, for its board. And the page's Stop on a running run.
export function registerFactoryPageRoutes(app: Hono, factory: FactoryStore) {
  app.get('/api/forks/:id/factory-runs', (context) =>
    context.json(factory.runsOf(context.req.param('id'))),
  );

  app.get('/api/explorations/:id/factory-runs/active', (context) =>
    context.json(factory.activeRunsOf(context.req.param('id'))),
  );

  app.get('/api/factory-runs/:id', (context) =>
    context.json(factory.runDetail(context.req.param('id'))),
  );

  // A decision the user makes now, so the page calls it directly, never later from its outbox.
  app.post('/api/factory-runs/:id/stop', (context) =>
    context.json(factory.stopRun(context.req.param('id'), 'Stopped from the page.')),
  );

  app.get('/api/factory-phases/:id/transcript', (context) => {
    const { after, limit } = transcriptQuery.parse(context.req.query());
    return context.json(factory.transcript(context.req.param('id'), after, limit));
  });
}
