import type { FactoryRunSummary } from '@shared/factory';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { api } from '../api';
import { onFactoryEvent } from '../stores/factory-events';

// The forks of a chat whose factory run is still going. Factory runs aren't part of the chat's
// state, so the list loads from the daemon, follows the run events live, and loads again whenever
// the chat's live connection comes back. A list that can't load, offline, counts as none.
export function useActiveFactoryRuns(explorationId: () => string, connected: () => boolean) {
  const runs = ref<FactoryRunSummary[]>([]);
  // Run changes that arrive while a load is under way, laid over its result, which may predate them.
  let changedDuringLoad: FactoryRunSummary[] | null = null;
  let latestLoad = 0;

  const apply = (list: FactoryRunSummary[], run: FactoryRunSummary) => [
    ...list.filter((each) => each.id !== run.id),
    ...(run.active ? [run] : []),
  ];

  async function load() {
    const loadNumber = ++latestLoad;
    changedDuringLoad = [];
    let loaded: FactoryRunSummary[];
    try {
      loaded = await api.activeFactoryRuns(explorationId());
    } catch {
      loaded = [];
    }
    if (loadNumber !== latestLoad) return;
    runs.value = changedDuringLoad.reduce(apply, loaded);
    changedDuringLoad = null;
  }

  watch(explorationId, () => void load(), { immediate: true });
  watch(connected, (isConnected) => isConnected && void load());

  const stopListening = onFactoryEvent((event) => {
    if (event.type !== 'factory-run.updated') return;
    changedDuringLoad?.push(event.run);
    runs.value = apply(runs.value, event.run);
  });
  onBeforeUnmount(stopListening);

  return computed(() => new Set(runs.value.map((run) => run.forkId)));
}
