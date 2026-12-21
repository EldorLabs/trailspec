import fs from 'node:fs';
import path from 'node:path';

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

export function appendEvent(planRepo: string, event: Omit<TrailspecEvent, 'ts' | 'source'> & { ts?: string; source?: TrailspecEvent['source'] }): void {
  try {
    const file = eventsFile(planRepo);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const full: TrailspecEvent = { ts: new Date().toISOString(), source: 'trailspec', ...event };
    fs.appendFileSync(file, `${JSON.stringify(full)}\n`, 'utf8');
  } catch {
    /* telemetry only */
  }
}

/** Events of the plan, oldest first; unreadable lines are skipped. */
export function readEvents(planRepo: string, story?: string): TrailspecEvent[] {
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
}
