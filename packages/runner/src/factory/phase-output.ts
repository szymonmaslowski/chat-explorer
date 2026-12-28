import {
  findingAnswerStatuses,
  findingSeverities,
  type BuilderReport,
  type Finding,
  type FindingAnswer,
  type ReviewerReport,
} from '@chat-explorer/shared/factory.js';

// What a phase is told when its final reply isn't the JSON it was asked for. It gets this once.
export const jsonRetryPrompt =
  'Your last reply was not the JSON asked for. Reply with only the JSON, nothing before or after it.';

export class PhaseOutputError extends Error {}

const maxText = 20_000;

type JsonObject = { [key: string]: unknown };

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function text(object: JsonObject, key: string, where: string, optional = false) {
  const value = object[key];
  if (value === undefined && optional) return '';
  if (typeof value !== 'string') throw new PhaseOutputError(`${where}: "${key}" must be text.`);
  return value.slice(0, maxText);
}

function oneOf<Value extends string>(
  object: JsonObject,
  key: string,
  values: readonly Value[],
  where: string,
) {
  const value = object[key];
  if (!values.includes(value as Value)) {
    throw new PhaseOutputError(`${where}: "${key}" must be one of ${values.join(', ')}.`);
  }
  return value as Value;
}

function list(object: JsonObject, key: string, where: string) {
  const value = object[key] ?? [];
  if (!Array.isArray(value)) throw new PhaseOutputError(`${where}: "${key}" must be a list.`);
  return value.map((entry, index) => {
    if (!isObject(entry))
      throw new PhaseOutputError(`${where}: ${key}[${index}] must be an object.`);
    return entry;
  });
}

function lineNumber(object: JsonObject, key: string, where: string) {
  const value = object[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new PhaseOutputError(`${where}: "${key}" must be a line number.`);
  }
  return value;
}

// The reply as JSON: the whole reply, or a single fenced block a model wraps it in anyway.
function replyObject(reply: string) {
  const trimmed = reply.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(trimmed);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fenced ? fenced[1]! : trimmed);
  } catch {
    throw new PhaseOutputError('The reply is not JSON.');
  }
  if (!isObject(parsed)) throw new PhaseOutputError('The reply is not a JSON object.');
  return parsed;
}

const answerOf = (entry: JsonObject, where: string): FindingAnswer => ({
  findingId: text(entry, 'findingId', where),
  status: oneOf(entry, 'status', findingAnswerStatuses, where),
  note: text(entry, 'note', where, true),
});

export function parseBuilderReport(reply: string): BuilderReport {
  const object = replyObject(reply);
  return {
    summary: text(object, 'summary', 'The report'),
    checks: text(object, 'checks', 'The report', true),
    answers: list(object, 'answers', 'The report').map((entry, index) =>
      answerOf(entry, `answers[${index}]`),
    ),
  };
}

const findingOf = (entry: JsonObject, where: string): Finding => ({
  id: text(entry, 'id', where),
  path: text(entry, 'path', where),
  startLine: lineNumber(entry, 'startLine', where),
  line: lineNumber(entry, 'line', where),
  severity: oneOf(entry, 'severity', findingSeverities, where),
  body: text(entry, 'body', where),
  suggestion: text(entry, 'suggestion', where, true),
});

// `openIds`: the findings still open from earlier rounds, whose ids a new finding may not take.
export function parseReviewerReport(reply: string, openIds: string[] = []): ReviewerReport {
  const object = replyObject(reply);
  const findings = list(object, 'findings', 'The review').map((entry, index) =>
    findingOf(entry, `findings[${index}]`),
  );
  const ids = findings.map((finding) => finding.id);
  if (new Set(ids).size !== ids.length) {
    throw new PhaseOutputError('The review: two findings share an id.');
  }
  const reused = ids.find((id) => openIds.includes(id));
  if (reused !== undefined) {
    throw new PhaseOutputError(
      `The review: the new finding ${reused} takes the id of an earlier finding still open. Give it a new id, and mark the earlier one in "previous".`,
    );
  }
  return {
    verdict: oneOf(object, 'verdict', ['approved', 'changes_requested'], 'The review'),
    summary: text(object, 'summary', 'The review'),
    previous: list(object, 'previous', 'The review').map((entry, index) => {
      const where = `previous[${index}]`;
      return {
        findingId: text(entry, 'findingId', where),
        status: oneOf(entry, 'status', ['resolved', 'open'], where),
        note: text(entry, 'note', where, true),
      };
    }),
    findings,
  };
}
