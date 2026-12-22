export const claudeModels = ['sonnet', 'opus'] as const;

export type ClaudeModel = (typeof claudeModels)[number];

export const defaultClaudeModel: ClaudeModel = 'sonnet';

// The models a one-shot completion may run on: the fork models, and a cheaper one for small jobs.
export type CompletionModel = ClaudeModel | 'haiku';
