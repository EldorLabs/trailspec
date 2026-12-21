import fs from 'node:fs';
import path from 'node:path';
import type { EventStore } from './contracts.js';
import { registry } from './extension-registry.js';

/**
 * Story event log: one JSON object per line in `<plan>/.trailspec/events.jsonl` (ignored by Git).
 * Trailspec writes the events it knows about (phases); any orchestrator publishes the rest with
 * `trailspec event` (PR, pipeline, corrections, how many subagents run in parallel...).
 * The monitor reads this log. Writing never throws: telemetry must not break the work.
 */
export type EventStatus = 'waiting' | 'running' | 'done' | 'failed';
export const EVENT_STATUSES: readonly EventStatus[] = ['waiting', 'running', 'done', 'failed'];

export interface TrailspecEvent {
  ts: string;
  /** Story folder name (`001-cupom`). */
  story: string;
  /** A phase id of the handoff, or a free stage name (`docs`, `pr`, `ci`, `correction`...). */
  target: string;
  status: EventStatus;
  repo?: string;
  /** Subagents working in parallel on this target. */
  agents?: number;
  attempt?: number;
  max?: number;
  note?: string;
  /** `trailspec` for events the CLI emits itself, `external` for `trailspec event`. */
  source: 'trailspec' | 'external';
}

export function eventsFile(planRepo: string): string {
  return path.join(planRepo, '.trailspec', 'events.jsonl');
}

/** Built-in store: one JSON object per line in the plan's `.trailspec/events.jsonl`. */
export const fileEventStore: EventStore = {
  append(planRepo, event) {
    const file = eventsFile(planRepo);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(event)}\n`, 'utf8');
  },
  read(planRepo, story) {
    const file = eventsFile(planRepo);
    if (!fs.existsSync(file)) return [];
    const out: TrailspecEvent[] = [];
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as TrailspecEvent;
        if (typeof e.story === 'string' && typeof e.target === 'string' && EVENT_STATUSES.includes(e.status) && (!story || e.story === story)) out.push(e);
      } catch {
        /* skip */
      }
    }
    return out;
  },
};

const store = (): EventStore => registry.eventStore() ?? fileEventStore;

export function appendEvent(planRepo: string, event: Omit<TrailspecEvent, 'ts' | 'source'> & { ts?: string; source?: TrailspecEvent['source'] }): void {
  try {
    store().append(planRepo, { ts: new Date().toISOString(), source: 'trailspec', ...event });
  } catch {
    /* telemetry only */
  }
}

/** Events of the plan, oldest first; unreadable lines are skipped. */
export function readEvents(planRepo: string, story?: string): TrailspecEvent[] {
  try {
    return store().read(planRepo, story);
  } catch {
    return [];
  }
}
