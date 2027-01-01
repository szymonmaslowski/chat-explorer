import { describe, expect, it } from 'vitest';
import { prepareAnswerSpeech } from '../src/speech/prepare-answers.js';
import { createTestSpeaker, createTestStore, seedConversation } from './helpers.js';

describe('reading answers aloud ahead', () => {
  it('prepares an answer as it arrives, and again once a part grew it', async () => {
    const { store, runs, bus } = createTestStore();
    const { explorationId, mainForkId } = seedConversation(store);
    const { speaker, inspected } = createTestSpeaker();
    prepareAnswerSpeech(bus, speaker, store);
    store.submit(explorationId, mainForkId, 'Two things, please');
    const lease = runs.claim(mainForkId, 'runner-a')!;
    runs.pendingInput(mainForkId, lease.leaseId);

    runs.addPart(mainForkId, lease.leaseId, { text: 'First part.' });
    runs.addPart(mainForkId, lease.leaseId, { text: 'Second part.' });

    await expect.poll(() => inspected).toEqual(['First part.', 'First part.\n\nSecond part.']);
  });
});
