import type { EventBus } from '../store/event-bus.js';
import type { ChatStore } from '../store/store.js';
import type { Speaker } from './speaker.js';

// Each live answer is rendered ahead, as it arrives and each time a part grows it: blocks already
// rendered come from the cache, which is keyed by their text.
export function prepareAnswerSpeech(bus: EventBus, speaker: Speaker, store: ChatStore) {
  bus.subscribe((_explorationId, event) => {
    if (event.type !== 'message.added' && event.type !== 'message.updated') return;
    const { message } = event;
    if (message.role === 'assistant' && message.source === 'live') {
      void speaker.prepare(message.id, message.content, store.answeredPart);
    }
  });
}
