// What intake remembers between sessions: the person's ADO identity, the last
// destination used in each workspace, the features last read for each team and
// each team's default area/iteration. Advisory only: stale data never blocks,
// and the person's answers always win.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { contextPath } from './settings.ts';
import { atomicJson } from './localState.ts';
import { isObject } from './util.ts';

export interface FeatureRow {
  id: number; title: string; state?: string; assignedTo?: string; areaPath?: string; iterationPath?: string; changedDate?: string;
}
export interface IntakeCache {
  schemaVersion: 1; adoIdentity?: string;
  lastDestination?: { team?: string; project?: string; local?: boolean };
  features?: Record<string, { fetchedAt: string; items: FeatureRow[] }>;
  teamDefaults?: Record<string, { areaPath?: string; iterationPath?: string; recordedAt?: string }>;
}
const cachePath = () => join(contextPath(), 'cache', 'intake.json');
export const teamKey = (org: string, project: string, team: string) => `${org}/${project}/${team}`.toLowerCase();

export function readIntakeCache(): IntakeCache {
  try {
    const raw = existsSync(cachePath()) ? JSON.parse(readFileSync(cachePath(), 'utf8')) : null;
    return isObject(raw) && raw.schemaVersion === 1 ? raw as unknown as IntakeCache : { schemaVersion: 1 };
  } catch { return { schemaVersion: 1 }; }
}
export function updateIntakeCache(change: (cache: IntakeCache) => IntakeCache | void): void {
  const cache = readIntakeCache();
  const next = change(cache) ?? cache;
  try { atomicJson(cachePath(), { ...next, schemaVersion: 1 }); } catch { /* a cache that cannot be written is only a slower next start */ }
}

const text = (v: unknown) => typeof v === 'string' && v.trim() ? v.trim() : undefined;
const identityText = (v: unknown) => isObject(v) ? text(v.uniqueName) ?? text(v.displayName) : text(v);
// Accepts flat rows or raw work items as the ADO tools return them ({id, fields:{...}}).
export function featureRows(items: unknown): FeatureRow[] {
  if (!Array.isArray(items)) return [];
  return items.slice(0, 200).flatMap(raw => {
    if (!isObject(raw)) return [];
    const f = isObject(raw.fields) ? raw.fields : {};
    const id = Number(raw.id ?? f['System.Id']), title = text(raw.title) ?? text(f['System.Title']);
    if (!Number.isSafeInteger(id) || id < 1 || !title) return [];
    const row: FeatureRow = { id, title };
    const state = text(raw.state) ?? text(f['System.State']), assigned = identityText(raw.assignedTo ?? f['System.AssignedTo']);
    const area = text(raw.areaPath) ?? text(f['System.AreaPath']), iteration = text(raw.iterationPath) ?? text(f['System.IterationPath']);
    const changed = text(raw.changedDate) ?? text(f['System.ChangedDate']);
    if (state) row.state = state;
    if (assigned) row.assignedTo = assigned;
    if (area) row.areaPath = area;
    if (iteration) row.iterationPath = iteration;
    if (changed) row.changedDate = changed;
    return [row];
  });
}
