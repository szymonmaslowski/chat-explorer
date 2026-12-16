import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import type { Config } from '@chat-explorer/shared/config.js';
import { defaultWhisperModel, whisperModels } from './dictation/models.js';
import { speechEngineNames } from './speech/engines.js';
import { claudeModels, defaultClaudeModel } from '@chat-explorer/shared/models.js';

const settingsSchema = z
  .object({
    publicUrl: z
      .url({ protocol: /^https?$/ })
      .nullable()
      .default(null)
      .transform((url) => (url ? new URL(url).origin : null)),
    defaultModel: z.enum(claudeModels).default(defaultClaudeModel),
    // Settings of the removed background sessions; still accepted so an old config.json loads.
    idleMinutes: z.number().optional(),
    maxSessions: z.number().optional(),
    // The runner next to the daemon answers forks.
    runner: z
      .object({
        enabled: z.boolean().default(false),
        maxParallel: z.number().int().positive().default(5),
        idleMinutes: z.number().positive().default(10),
      })
      .strict()
      .prefault({}),
    dictation: z
      .object({
        model: z.enum(whisperModels).default(defaultWhisperModel),
        language: z.string().default('auto'),
      })
      .strict()
      .prefault({}),
    speech: z
      .object({
        // Chatterbox when installed, otherwise the Mac's own voices. Silent is for tests.
        engine: z.enum(speechEngineNames).default('chatterbox'),
        cacheMegabytes: z.number().positive().default(1024),
      })
      .strict()
      .prefault({}),
  })
  .strict();

export type Settings = z.infer<typeof settingsSchema>;

export class SettingsError extends Error {}

// The runner's part of the settings, which it gets in its environment instead of reading the file.
export const runnerSettingsEnv = (settings: Settings) => ({
  CHAT_EXPLORER_RUNNER_MAX_PARALLEL: String(settings.runner.maxParallel),
  CHAT_EXPLORER_RUNNER_IDLE_MINUTES: String(settings.runner.idleMinutes),
});

export function loadSettings(config: Config): Settings {
  const fromFile: object = existsSync(config.settingsPath)
    ? parseJson(readFileSync(config.settingsPath, 'utf8'), config.settingsPath)
    : {};
  const publicUrl = process.env.CHAT_EXPLORER_PUBLIC_URL;
  const result = settingsSchema.safeParse(publicUrl ? { ...fromFile, publicUrl } : fromFile);
  if (!result.success) {
    throw new SettingsError(
      `Invalid settings in ${config.settingsPath}:\n${z.prettifyError(result.error)}`,
    );
  }
  return result.data;
}

function parseJson(text: string, path: string): object {
  try {
    return JSON.parse(text);
  } catch {
    throw new SettingsError(`${path} is not valid JSON.`);
  }
}
