import type { AdeLibraryStore } from './libraryStore';
import type { AdeMachinePool } from './machinePool';
import type { TranscriptSessionState } from '../types';

const phases = ['queued', 'running', 'waiting_approval', 'publishing', 'succeeded', 'failed', 'stopped', 'conflict', 'outcome_unknown'] as const;
type Phase = typeof phases[number];
export interface TraceStep {
  step: number;
  lane: number;
  run: number;
  phase: Phase | 'idle' | 'removed';
  cursor: number;
  active: boolean;
  submitting: boolean;
  reconnecting: boolean;
  control: 'stop' | 'decision' | null;
}

function fields(tr: TranscriptSessionState | undefined, active: boolean) {
  const tail = tr?.runs.at(-1);
  const phase = tail && phases.includes(tail.state) ? tail.state : 'idle';
  const cursor = tail && Number.isSafeInteger(tail.sequence) ? tail.sequence : 0;
  const control = tr?.resolving === 'stop' ? 'stop' : null;
  return { phase, cursor, active, submitting: !!tr?.submitting, reconnecting: !!tr?.reconnecting,
    control: control ?? (tr?.resolving ? 'decision' : null) } as const;
}

/** Opt-in, in-memory only. Never copy event objects, identifiers, timestamps,
 * prompts, titles, tool payloads, file paths, attachment bytes or error strings. */
export function recordAdeTrace(library: AdeLibraryStore, pool: AdeMachinePool) {
  const steps: TraceStep[] = [];
  const lanes = new Map<string, { lane: number; last: string; run: number; tail?: string }>();
  let count = 0;
  let step = 0;
  const push = (entry: Omit<TraceStep, 'step'>) => {
    steps.push({ step: ++step, ...entry });
    if (steps.length > 512) steps.shift();
  };
  const observe = () => {
    const { transcripts } = pool.getSnapshot();
    const focused = library.getSnapshot().active.focusedSessionId;
    for (const [key, lane] of lanes) {
      if (Object.hasOwn(transcripts, key)) continue;
      push({ ...fields(undefined, false), phase: 'removed', lane: lane.lane, run: lane.run });
      lanes.delete(key);
    }
    for (const [key, tr] of Object.entries(transcripts)) {
      const lane = lanes.get(key) ?? { lane: ++count, last: '', run: 0, tail: undefined };
      lanes.set(key, lane);
      const tail = tr.runs.at(-1)?.id;
      if (tail && lane.tail !== tail) { lane.run++; lane.tail = tail; }
      const entry = { lane: lane.lane, run: lane.run, ...fields(tr, focused === key) };
      const value = JSON.stringify(entry);
      if (value === lane.last) continue;
      push(entry);
      lane.last = value;
    }
  };
  const stopPool = pool.subscribe(observe);
  const stopLibrary = library.subscribe(observe);
  observe();
  return {
    snapshot: () => steps.map(row => ({ ...row })),
    stop: () => { stopPool(); stopLibrary(); lanes.clear(); },
  };
}
