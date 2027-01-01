import type { TranscriptEntry } from '@shared/factory';
import { computed, onBeforeUnmount, ref, watch, type Ref } from 'vue';
import { api } from '../api';
import { transcriptSteps } from '../lib/factory-run';
import { onFactoryEvent } from '../stores/factory-events';

// A factory phase's transcript as steps. Its entries are read when asked, as when the transcript
// opens; those that arrive live are added as they come. Live events are lost while the chat's
// connection is down, so once read it reads on from where it read when the connection comes back
// and when the phase ends.
export function useFactoryTranscript(
  phaseId: string,
  options: { running: Ref<boolean>; connected: Ref<boolean>; onGrew: () => void },
) {
  const entries = ref(new Map<number, TranscriptEntry>());
  const loaded = ref(false);
  const failed = ref(false);

  // The newest entry read in order from the daemon: those after it may be missing, as live events
  // don't say whether any came before them unseen.
  let readUpTo = 0;
  let reading: Promise<void> | null = null;

  function readOn() {
    reading ??= (async () => {
      try {
        for (;;) {
          const page = await api.factoryTranscript(phaseId, readUpTo);
          for (const entry of page.entries) entries.value.set(entry.id, entry);
          readUpTo = page.entries.at(-1)?.id ?? readUpTo;
          if (page.nextAfter === null) break;
        }
        loaded.value = true;
        failed.value = false;
      } catch {
        failed.value = true;
      } finally {
        reading = null;
      }
    })();
    return reading;
  }
  // A running phase's steps are read at once: one whose record counts none yet may have some by now.
  if (options.running.value) void readOn();
  watch(options.connected, (connected) => {
    if (connected && loaded.value) void readOn().then(options.onGrew);
  });
  watch(options.running, (running) => !running && loaded.value && void readOn());

  const stopListening = onFactoryEvent((event) => {
    if (event.type !== 'factory-transcript.added' || event.phaseId !== phaseId) return;
    for (const entry of event.entries) entries.value.set(entry.id, entry);
    options.onGrew();
  });
  onBeforeUnmount(stopListening);

  const steps = computed(() =>
    transcriptSteps([...entries.value.values()].sort((first, second) => first.id - second.id)),
  );
  return { steps, loaded, failed, readOn };
}
