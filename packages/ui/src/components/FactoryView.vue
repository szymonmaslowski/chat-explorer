<script setup lang="ts">
import { computed } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import FactoryRunList from './FactoryRunList.vue';
import FactoryRunView from './FactoryRunView.vue';

// A fork's factory runs, in place of its conversation as its Brief is: the list, or one run when
// `?run=` names it. Opening a run and going back change only the address, as the Brief toggle does.
defineProps<{ forkId: string; connected: boolean }>();

const route = useRoute();
const router = useRouter();
const runId = computed(() => (typeof route.query.run === 'string' ? route.query.run : null));

const openRun = (id: string) =>
  router.replace({ path: route.path, query: { ...route.query, view: 'factory', run: id } });
const backToList = () => {
  const { run: _run, ...query } = route.query;
  return router.replace({ path: route.path, query: { ...query, view: 'factory' } });
};
</script>

<template>
  <FactoryRunView
    v-if="runId"
    :key="runId"
    :run-id="runId"
    :connected="connected"
    @back="backToList"
  />
  <FactoryRunList v-else :fork-id="forkId" :connected="connected" @open="openRun" />
</template>
