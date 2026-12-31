<script setup lang="ts">
import type { FactoryPhase, FactoryRunDetail } from '@shared/factory';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { api } from '../api';
import { formatDateTime } from '../lib/date-time';
import {
  factorySections,
  formatDuration,
  joinPhaseCopies,
  mergePhases,
  pullRequestUrl,
  resolvedRounds,
  runFailed,
  stopReasonText,
} from '../lib/factory-run';
import { notOffline, offline } from '../lib/online';
import { pageScroller, scrollPageTo } from '../lib/page-scroll';
import { onFactoryEvent } from '../stores/factory-events';
import ConfirmButton from './ConfirmButton.vue';
import FactoryPhaseDetails from './FactoryPhaseDetails.vue';
import MediaIcon from './MediaIcon.vue';

// One factory run, read like the chat: its states oldest first, each under a header that stays at
// the top while its details scroll, and it opens at the newest. A running run takes its new phases,
// state changes and steps as they come, and stays at the newest while the reader is there.
const props = defineProps<{ runId: string; connected: boolean }>();
const emit = defineEmits<{ back: [] }>();

const detail = ref<FactoryRunDetail | null>(null);
const failedToLoad = ref(false);

// Within this of the end, the reader follows what comes.
const atEndWithinPx = 48;
const atEnd = () => {
  const scroller = pageScroller();
  return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < atEndWithinPx;
};
const toEnd = () => scrollPageTo({ top: pageScroller().scrollHeight });
// Keeps the reader at the newest when a change comes while they are there.
async function following(change: () => void) {
  const wasAtEnd = atEnd();
  change();
  await nextTick();
  if (wasAtEnd) toEnd();
}

// Every phase that came live, kept so a read can't take one back: the run's update that starts a
// read can come just before a new phase, which the read may predate.
const livePhases = new Map<string, FactoryPhase>();
// Reads can finish in another order than they started: one older than the read shown is stale.
let readsStarted = 0;
let readShown = 0;

async function load() {
  const read = ++readsStarted;
  try {
    const loaded = await api.factoryRun(props.runId);
    if (read < readShown) return;
    readShown = read;
    const opening = detail.value === null;
    await following(
      () => (detail.value = { ...loaded, phases: mergePhases(loaded.phases, livePhases.values()) }),
    );
    failedToLoad.value = false;
    if (opening) {
      await nextTick();
      toEnd();
    }
  } catch {
    failedToLoad.value = detail.value === null;
  }
}
onMounted(load);
watch(
  () => props.connected,
  (connected) => connected && void load(),
);

const stopListening = onFactoryEvent((event) => {
  if (event.type === 'factory-phase.updated' && event.phase.runId === props.runId) {
    const known = livePhases.get(event.phase.id);
    const phase = known ? joinPhaseCopies(known, event.phase) : event.phase;
    livePhases.set(phase.id, phase);
    const current = detail.value;
    if (current) {
      void following(() => {
        detail.value = { ...current, phases: mergePhases(current.phases, [phase]) };
      });
    }
  }
  // The run's own record carries what its summary leaves out, such as the Done scan. An update
  // before the first read is answered may be newer than that read, so it reads too.
  if (event.type === 'factory-run.updated' && event.run.id === props.runId) void load();
});
onBeforeUnmount(stopListening);
const onGrew = () => void following(() => {});

const run = computed(() => detail.value?.run ?? null);
const active = computed(
  () =>
    run.value?.state === 'building' ||
    run.value?.state === 'reviewing' ||
    run.value?.state === 'fixing',
);
const sections = computed(() => (detail.value ? factorySections(detail.value) : []));
const resolvedIn = computed(() => resolvedRounds(detail.value?.phases ?? []));
const title = computed(() => run.value?.task.split('\n')[0]!.trim() ?? '');
const short = (sha: string | null) => (sha ? sha.slice(0, 12) : 'no commit');
const sectionTimes = (startedAt: number, endedAt: number | null) =>
  endedAt === null
    ? `${formatDateTime(startedAt)} · running`
    : endedAt === startedAt
      ? formatDateTime(startedAt)
      : `${formatDateTime(startedAt)} to ${formatDateTime(endedAt)} · ${formatDuration(endedAt - startedAt)}`;

const stopping = ref(false);
const stopFailed = ref<string | null>(null);
async function stop() {
  stopping.value = true;
  stopFailed.value = null;
  try {
    await api.stopFactoryRun(props.runId);
  } catch (error) {
    stopFailed.value = error instanceof Error ? error.message : 'Could not stop the run.';
  } finally {
    stopping.value = false;
  }
}
</script>

<template>
  <section class="factory-run" aria-label="Factory run">
    <div class="run-bar">
      <button type="button" class="back" @click="emit('back')">
        <MediaIcon name="back" /><span>All runs</span>
      </button>
      <ConfirmButton
        v-if="active"
        label="Stop"
        armed-label="Stop the run?"
        danger
        :disabled="offline || stopping"
        :title="offline ? notOffline : 'Stop this factory run'"
        @confirm="stop"
      />
    </div>
    <p v-if="stopFailed" class="error">{{ stopFailed }}</p>
    <p v-if="failedToLoad" class="muted">Could not load this factory run.</p>
    <p v-else-if="!detail || !run" class="muted">Loading…</p>
    <template v-else>
      <h2 class="title" :class="{ failed: runFailed(run) }">{{ title }}</h2>
      <p class="started muted">Started {{ formatDateTime(run.createdAt) }}</p>

      <div v-if="!detail.phaseHistory && detail.phases.length === 0" class="no-history">
        <p class="muted">
          This run is from before phases were recorded, and nothing rebuilt them: it keeps only what
          its last phases left.
        </p>
        <p v-if="run.progress.builderReport">
          <strong>Builder's last report:</strong> {{ run.progress.builderReport.summary }}
        </p>
        <p v-if="run.progress.reviewSummary">
          <strong>Last review:</strong> {{ run.progress.reviewSummary }}
        </p>
      </div>

      <section
        v-for="section in sections"
        :key="section.key"
        class="state-section"
        :class="[section.state, { failed: section.state === 'stopped' && runFailed(run) }]"
        :data-state="section.title"
      >
        <header class="state-header">
          <h3>{{ section.title }}</h3>
          <span class="times">{{ sectionTimes(section.startedAt, section.endedAt) }}</span>
        </header>

        <FactoryPhaseDetails
          v-for="phase in section.phases"
          :key="phase.id"
          :phase="phase"
          :resolved-in="resolvedIn"
          :connected="connected"
          @grew="onGrew"
        />

        <template v-if="section.state === 'done'">
          <h4 class="end-heading">Reviewed state</h4>
          <ul class="reviewed">
            <li v-for="repo in run.progress.doneScan?.repos ?? []" :key="repo.path">
              <code>{{ repo.path }}</code> at <code>{{ short(repo.head) }}</code
              >,
              {{ repo.clean ? 'clean' : 'with uncommitted changes' }}
            </li>
          </ul>
        </template>
        <template v-if="section.state === 'stopped'">
          <p class="reason">
            <strong>{{ run.stopReason ? stopReasonText[run.stopReason] : 'Stopped' }}.</strong>
            <template v-if="run.progress.stopDetail"> {{ run.progress.stopDetail }}</template>
          </p>
        </template>
        <template v-if="section.state === 'done' || section.state === 'stopped'">
          <template v-if="detail.gates.length > 0">
            <h4 class="end-heading">Review gate</h4>
            <ul class="gates">
              <li
                v-for="gate in detail.gates"
                :key="gate.decidedAt"
                :class="{ refused: !gate.verdict.posted }"
              >
                <template v-if="gate.verdict.posted">
                  Passed:
                  <a :href="pullRequestUrl(gate)!" target="_blank" rel="noopener"
                    >{{ gate.verdict.repository }}#{{ gate.pullRequest }}</a
                  >
                  (<code>{{ gate.repoPath }}</code
                  >)
                </template>
                <template v-else>
                  Refused for pull request #{{ gate.pullRequest }} (<code>{{ gate.repoPath }}</code
                  >): {{ gate.verdict.reason }}
                </template>
              </li>
            </ul>
          </template>
        </template>
      </section>
    </template>
  </section>
</template>

<style scoped>
.factory-run {
  padding: 0.5rem 0 1rem;
}

.run-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}

.back {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  padding: 0.25rem 0.5rem 0.25rem 0;
  border: none;
  background: none;
  color: var(--accent);
  font: inherit;
}

.title {
  margin: 0.75rem 0 0.15rem;
  font-size: 1.1rem;
  overflow-wrap: anywhere;
}

.title.failed {
  color: var(--danger);
}

.started {
  margin: 0 0 0.75rem;
  font-size: 0.8rem;
}

.no-history {
  margin: 0.5rem 0 1rem;
  font-size: 0.9rem;
}

.state-section {
  margin-top: 0.5rem;
}

/* The state the details below belong to stays in sight while they scroll. */
.state-header {
  position: sticky;
  top: 0;
  z-index: 1;
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0.15rem 0.75rem;
  padding: 0.5rem 0 0.4rem;
  border-bottom: 1px solid var(--border);
  background: var(--background);
}

.state-header h3 {
  margin: 0;
  font-size: 0.95rem;
}

.times {
  font-size: 0.75rem;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}

.done .state-header h3 {
  color: var(--success);
}

.failed .state-header h3,
.reason,
.error {
  color: var(--danger);
}

.stopped:not(.failed) .reason {
  color: var(--text-muted);
}

.end-heading {
  margin: 0.75rem 0 0.25rem;
  font-size: 0.85rem;
}

.reviewed,
.gates {
  margin: 0.25rem 0;
  padding-left: 1.1rem;
  font-size: 0.85rem;
  overflow-wrap: anywhere;
}

.gates .refused {
  color: var(--danger);
}

.reason {
  margin: 0.75rem 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
