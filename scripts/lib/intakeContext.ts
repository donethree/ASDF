// What intake already knows when a session starts, so the agent can ask every
// intake question in one form without looking anything up first: the
// configured teams, the repository this session runs in, the person's ADO
// identity and the Features last read for each team.
import { resolve } from 'node:path';
import { getConfig } from './settings.ts';
import { intakeRoots } from './backlogIntake.ts';
import { readIntakeCache, teamKey } from './intakeCache.ts';
import { PROFILE_IDS } from './harness.ts';

const FRESH_HOURS = 24;
const same = (a: string, b: string) => resolve(a).replace(/[\\/]+$/, '').toLowerCase() === resolve(b).replace(/[\\/]+$/, '').toLowerCase();
const inside = (path: string, root: string) => { const p = resolve(path).toLowerCase(), r = resolve(root).replace(/[\\/]+$/, '').toLowerCase(); return p === r || p.startsWith(`${r}\\`) || p.startsWith(`${r}/`); };

export function intakeContext(cwd: string, now = Date.now()) {
  const config = getConfig() as any, cache = readIntakeCache();
  const servers = new Map<string, string | null>(((config?.orgs ?? []) as { org: string; mcpServer?: string }[]).map(o => [o.org.toLowerCase(), o.mcpServer ?? null]));
  const teams = intakeRoots().destinations.filter(d => d.scope.kind === 'team').map(d => {
    const team = (d.scope as { team: string }).team, key = teamKey(d.org, d.project, team), cached = cache.features?.[key];
    const ageHours = cached ? Math.round((now - Date.parse(cached.fetchedAt)) / 36e5) : null;
    const server = servers.get(d.org.toLowerCase()) ?? null;
    return { team, project: d.project, org: d.org,
      features: cached && ageHours !== null && ageHours < FRESH_HOURS ? cached.items.slice(0, 40).map(f => ({ id: f.id, title: f.title })) : null,
      ...(cached ? { featuresAgeHours: ageHours } : {}),
      ...(!cached || ageHours === null || ageHours >= FRESH_HOURS ? { readFeatures: [
        { tool: `${server ? `${server}-` : ''}wit_backlog`, arguments: { action: 'list_work_items', project: d.project, team, backlogId: 'Microsoft.FeatureCategory' } },
        { tool: `${server ? `${server}-` : ''}wit_work_item`, arguments: { action: 'get_batch', ids: '<the IDs it returned>', fields: ['System.Title', 'System.State', 'System.AreaPath', 'System.IterationPath'] } }] } : {}) };
  });
  const workspaces = ((config?.workspaces ?? []) as { path: string; repo?: string; name?: string; org?: string; project?: string }[]);
  const here = workspaces.find(w => inside(cwd, w.path)) ?? null;
  return { schemaVersion: 1, profiles: PROFILE_IDS, workItemTypes: config?.workItemTypes ?? null,
    teams, workspace: here ? { path: here.path, repo: here.repo ?? here.name ?? null, org: here.org ?? null, project: here.project ?? null } : null,
    workspaces: workspaces.map(w => w.path).filter(p => !here || !same(p, here.path)).slice(0, 10),
    adoIdentity: config?.adoIdentity ?? cache.adoIdentity ?? null, lastDestination: cache.lastDestination ?? null };
}
