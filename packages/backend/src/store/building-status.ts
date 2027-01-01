import type { FactoryRun } from '@chat-explorer/shared/factory.js';
import type { ForkRun } from '@chat-explorer/shared/types.js';

// Where an active factory run is, as a fork's status says it.
export function factoryRunDetail(run: Pick<FactoryRun, 'state' | 'round'>) {
  if (run.state === 'reviewing') return `Reviewer, round ${run.round}`;
  if (run.state === 'fixing') return `Builder, round ${run.round}`;
  return 'Builder';
}

// A fork's run while its factory run is active. An idle agent shows the fork as building, with the
// run's phase and round. An agent the owner wrote to mid-run keeps its working, which is what the
// fork answers now and what a reply waits on, with the factory's phase and round beside it. An agent
// waiting or failed keeps its own status and detail, which the owner has to act on.
export function withFactoryRun(run: ForkRun, factory: FactoryRun | null): ForkRun {
  if (!factory || factory.endedAt !== null) return run;
  const detail = factoryRunDetail(factory);
  if (run.status === 'idle') return { ...run, status: 'building', statusDetail: detail };
  if (run.status === 'working') return { ...run, statusDetail: detail };
  return run;
}
