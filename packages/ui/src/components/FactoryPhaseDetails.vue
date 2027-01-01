<script setup lang="ts">
import type { FactoryPhase, Finding } from '@shared/factory';
import { renderMarkdown } from '@shared/markdown';
import { computed, toRef } from 'vue';
import { useFactoryTranscript } from '../composables/useFactoryTranscript';
import { formatDateTime } from '../lib/date-time';
import StepTranscript from './StepTranscript.vue';

// One phase of a factory run: what it was given, what it answered or why it didn't, and what it
// did on the way.
const props = defineProps<{
  phase: FactoryPhase;
  // By finding, the round of the review that later resolved it.
  resolvedIn: Map<string, number>;
  // Whether the chat's live connection is open, which its transcript reads on from when it returns.
  connected: boolean;
}>();
const emit = defineEmits<{ grew: [] }>();

const roleName = computed(() => (props.phase.role === 'builder' ? 'Builder' : 'Reviewer'));
const running = computed(() => props.phase.endedAt === null);

const transcript = useFactoryTranscript(props.phase.id, {
  running,
  connected: toRef(props, 'connected'),
  onGrew: () => emit('grew'),
});
const { steps, loaded, failed } = transcript;
// The phase's steps told as a turn's summary tells the conversation's, so its transcript reads the
// same: how many, from the phase's record until they are read, and from its start to its end, or to
// its newest step while it runs, which that step is timed by.
const transcriptSummary = computed(() => ({
  count: loaded.value ? steps.value.length : Math.max(props.phase.stepCount, steps.value.length),
  interrupted: false,
  firstAt: props.phase.startedAt,
  lastAt: props.phase.endedAt ?? steps.value.at(-1)?.createdAt ?? props.phase.startedAt,
}));
// The message, as a conversation message shows it: the task, the ranges, the index of changed
// files, the Builder's report and the open findings are all in it.
const messageHtml = computed(() => renderMarkdown(props.phase.message));
const short = (sha: string | null) => (sha ? sha.slice(0, 12) : 'no commit');

const outcomeText: Record<NonNullable<FactoryPhase['outcome']>, string> = {
  answered: 'Answered',
  failed: 'Failed',
  cancelled: 'Cancelled',
  interrupted: 'Interrupted, run again',
};

const lines = (finding: Finding) =>
  finding.line === null
    ? finding.path
    : `${finding.path}:${finding.startLine !== null && finding.startLine !== finding.line ? `${finding.startLine}-` : ''}${finding.line}`;
</script>

<template>
  <article class="factory-phase" :class="[phase.role, { running }]">
    <header class="phase-header">
      <h4>{{ roleName }}</h4>
      <span class="meta">
        {{ phase.model }} · effort {{ phase.effort ?? 'default' }} · round {{ phase.round }} ·
        {{ formatDateTime(phase.startedAt) }}
        <template v-if="phase.endedAt"> to {{ formatDateTime(phase.endedAt) }}</template>
      </span>
      <span v-if="phase.backfilled" class="badge">Rebuilt from the session file</span>
      <span v-if="phase.resumedAfter" class="badge"
        >Resumed once after: {{ phase.resumedAfter }}</span
      >
    </header>

    <ul v-if="phase.inputScan.repos.length > 0" class="repos">
      <li v-for="repo in phase.inputScan.repos" :key="repo.path">
        <code>{{ repo.path }}</code>
        on {{ repo.branch ? repo.branch : 'a detached HEAD' }} at
        <code>{{ short(repo.head) }}</code>
      </li>
    </ul>

    <details class="input">
      <summary>Message it received</summary>
      <!-- eslint-disable-next-line vue/no-v-html -->
      <div class="message-text" v-html="messageHtml" />
    </details>

    <div class="output">
      <p v-if="running" class="phase-working">Working…</p>
      <template v-else-if="phase.outcome !== 'answered'">
        <p class="failure">
          <strong>{{ phase.outcome ? outcomeText[phase.outcome] : 'Ended' }}:</strong>
          {{ phase.failure ?? 'No reason was recorded.' }}
        </p>
      </template>
      <template v-else-if="phase.role === 'builder' && phase.report">
        <p class="summary"><strong>Summary:</strong> {{ phase.report.summary }}</p>
        <p class="checks"><strong>Checks:</strong> {{ phase.report.checks }}</p>
        <ul v-if="phase.report.answers.length > 0" class="answers">
          <li v-for="answer in phase.report.answers" :key="answer.findingId">
            <code>{{ answer.findingId }}</code> <span class="status">{{ answer.status }}</span
            ><template v-if="answer.note">: {{ answer.note }}</template>
          </li>
        </ul>
      </template>
      <template v-else-if="phase.role === 'reviewer' && phase.report">
        <p
          class="verdict"
          :class="phase.report.verdict === 'approved' ? 'approved' : 'changes-requested'"
        >
          {{ phase.report.verdict === 'approved' ? 'Approved' : 'Changes requested' }}
        </p>
        <p class="summary">{{ phase.report.summary }}</p>
        <ul v-if="phase.report.previous.length > 0" class="previous">
          <li v-for="previous in phase.report.previous" :key="previous.findingId">
            <code>{{ previous.findingId }}</code>
            <span :class="previous.status">{{
              previous.status === 'resolved' ? 'resolved' : 'still open'
            }}</span
            ><template v-if="previous.note">: {{ previous.note }}</template>
          </li>
        </ul>
        <ol v-if="phase.report.findings.length > 0" class="findings">
          <li v-for="finding in phase.report.findings" :key="finding.id">
            <details>
              <summary>
                <code>{{ finding.id }}</code>
                <span class="severity" :class="finding.severity">{{ finding.severity }}</span>
                <code>{{ lines(finding) }}</code>
                <span v-if="resolvedIn.has(finding.id)" class="resolved-in">
                  resolved in round {{ resolvedIn.get(finding.id) }}
                </span>
              </summary>
              <p class="body">{{ finding.body }}</p>
              <p v-if="finding.suggestion" class="suggestion">
                <strong>Suggestion:</strong> {{ finding.suggestion }}
              </p>
            </details>
          </li>
        </ol>
      </template>
    </div>

    <StepTranscript
      :steps="steps"
      :working="running"
      :summary="transcriptSummary"
      @load="transcript.readOn()"
    >
      <template #status>
        <p v-if="failed" class="muted transcript-note">Could not load the transcript.</p>
        <template v-else-if="steps.length === 0">
          <p v-if="loaded || transcriptSummary.count === 0" class="muted transcript-note">
            No step yet.
          </p>
          <p v-else class="muted transcript-note">Loading…</p>
        </template>
      </template>
      <template #after>
        <p v-if="phase.transcriptTruncated" class="muted transcript-note">
          The transcript reached its cap; later steps weren't kept.
        </p>
      </template>
    </StepTranscript>
  </article>
</template>

<style scoped>
.transcript-note {
  margin: 0.25rem 0 0 1.6rem;
  font-size: 0.8rem;
}

.factory-phase {
  margin: 0.75rem 0 1.25rem;
}

.phase-header {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0.25rem 0.6rem;
}

.phase-header h4 {
  margin: 0;
  font-size: 0.95rem;
}

.meta {
  font-size: 0.75rem;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}

.badge {
  padding: 0 0.4rem;
  border-radius: var(--radius);
  background: var(--surface-muted);
  font-size: 0.7rem;
  color: var(--text-muted);
}

.repos {
  margin: 0.35rem 0;
  padding-left: 1.1rem;
  font-size: 0.8rem;
  color: var(--text-muted);
}

.input {
  margin: 0.5rem 0;
}

.input summary,
.findings summary {
  cursor: pointer;
}

.input summary {
  font-size: 0.85rem;
  color: var(--text-muted);
}

.message-text {
  margin-top: 0.5rem;
  padding: 0.5rem 0.75rem;
  border-left: 3px solid var(--border);
  overflow-wrap: anywhere;
  line-height: 1.55;
}

.message-text :deep(h1),
.message-text :deep(h2),
.message-text :deep(h3) {
  margin: 0.75rem 0 0.35rem;
  font-size: 1rem;
}

.message-text > :deep(:first-child) {
  margin-top: 0;
}

.message-text > :deep(:last-child) {
  margin-bottom: 0;
}

.output p {
  margin: 0.35rem 0;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.phase-working {
  color: var(--accent);
}

.failure {
  color: var(--danger);
}

.verdict {
  display: inline-block;
  padding: 0.1rem 0.5rem;
  border-radius: var(--radius);
  font-weight: 600;
  font-size: 0.85rem;
}

.verdict.approved {
  background: var(--success);
  color: var(--background);
}

.verdict.changes-requested {
  background: var(--danger);
  color: var(--background);
}

.answers,
.previous,
.findings {
  margin: 0.35rem 0;
  padding-left: 1.1rem;
  font-size: 0.85rem;
}

.findings li {
  margin: 0.25rem 0;
}

.findings summary {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0.25rem 0.5rem;
}

.severity {
  font-size: 0.75rem;
  text-transform: uppercase;
}

.severity.blocker,
.severity.major {
  color: var(--danger);
}

.severity.nit {
  color: var(--text-muted);
}

.resolved,
.resolved-in {
  color: var(--success);
}

.resolved-in {
  font-size: 0.75rem;
}

.status {
  font-weight: 600;
}

.body,
.suggestion {
  padding-left: 0.5rem;
}
</style>
