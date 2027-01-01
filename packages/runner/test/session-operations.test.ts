import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { checkSessionOperations } from '../src/claude-session-check.js';
import { newestBuiltImage } from '../src/claude-image.js';

// Checks that start real containers always run, so a merge can't pass without them. Only a place
// with no Docker skips them, by setting CHAT_EXPLORER_DOCKER_TESTS=0: coding fork containers do.
const dockerTests = process.env.CHAT_EXPLORER_DOCKER_TESTS !== '0';
const run = promisify(execFile);

describe.skipIf(!dockerTests)("the engine image and forks' sessions", () => {
  it('records the entry a turn ends at, copies a session to another fork, cuts it there and resumes the cut', async () => {
    await run('docker', ['version', '--format', '{{.Server.Version}}']).catch(() => {
      throw new Error(
        'Docker is not reachable. Start it, or set CHAT_EXPLORER_DOCKER_TESTS=0 where it cannot run.',
      );
    });
    const image = await newestBuiltImage();
    if (!image) throw new Error('Build the runner image first: start the runner once.');
    expect(await checkSessionOperations(image)).toEqual({ available: true, reason: null });
  }, 300_000);
});
