import type { ExplorationEvent } from '@shared/types';

export type FactoryEvent = Extract<
  ExplorationEvent,
  { type: 'factory-run.updated' | 'factory-phase.updated' | 'factory-transcript.added' }
>;

export const factoryEventTypes: FactoryEvent['type'][] = [
  'factory-run.updated',
  'factory-phase.updated',
  'factory-transcript.added',
];

export const isFactoryEvent = (event: ExplorationEvent): event is FactoryEvent =>
  (factoryEventTypes as string[]).includes(event.type);

// A factory run's records come from the daemon on demand, not with the chat, so its live events
// go to the views showing them rather than into the chat's state, kept on the device.
const listeners = new Set<(event: FactoryEvent) => void>();

export function onFactoryEvent(listener: (event: FactoryEvent) => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function emitFactoryEvent(event: FactoryEvent) {
  for (const listener of listeners) listener(event);
}
