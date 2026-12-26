import { silentWav } from '../dictation/whisper.js';
import type { SpeechEngine } from './engines.js';

// Roughly the pace of a speaking voice, so each block lasts about as long as it would read aloud.
const charactersPerSecond = 15;
// Long enough to pause and seek in, short enough that tests reach the end of an answer quickly.
const shortestSeconds = 2;
const longestSeconds = 10;

// Speaks every language as silence, on any system. The end-to-end tests use it in place of a real
// speech engine, which a Linux machine or a coding fork's container lacks.
export function silentEngine(): SpeechEngine {
  return {
    name: 'silent',
    contentType: 'audio/wav',
    rendersAhead: false,
    timeoutMs: 5_000,
    available: () => true,
    voiceFor: ({ language }) => language ?? '',
    synthesize: async (text) => {
      const seconds = Math.min(
        longestSeconds,
        Math.max(shortestSeconds, Math.ceil(text.length / charactersPerSecond)),
      );
      return new Uint8Array(silentWav(seconds, 8_000));
    },
  };
}
