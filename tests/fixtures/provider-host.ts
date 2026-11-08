import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { atomicJson } from '../../scripts/lib/localState.ts';
import type { McpCapability } from '../../scripts/lib/providerBridge.ts';
const scope = { org: 'contoso', project: 'Storage', scope: { kind: 'project', areaPaths: [] } };
const connection = { id: 'arbitrary-actual-connection', org: 'contoso' };
const item = { org: 'contoso', project: 'Storage', id: 81, revision: 4, type: 'User Story', title: 'Unowned parent',
  parentId: null, assignee: 'other@example.test', assignedToMe: false, areaPath: 'Storage\\Team', iterationPath: 'Storage\\Sprint 1', fields: {} };
export default {
  provider: {
    async discover() {
      const capabilities: Omit<McpCapability, 'connectionId'>[] = [
        { id: 'fixture.process', operation: 'process', parameters: { project: 'project' }, fixed: {} },
        { id: 'fixture.page', operation: 'page', parameters: { project: 'project', level: 'level' }, fixed: {} },
        { id: 'fixture.items', operation: 'items', parameters: { project: 'project', id: 'id' }, fixed: {} },
        { id: 'fixture.identity', operation: 'current-user', parameters: {}, fixed: { operation: 'authenticated-current-principal' } },
        { id: 'fixture.create', operation: 'create-ado-work', parameters: { project: 'project', type: 'type', fields: 'fields' },
          fixed: {}, fields: ['System.Title', 'System.AssignedTo', 'System.AreaPath', 'System.IterationPath', 'Custom.Cost'],
          fieldFormat: 'name-value-array', assignmentFormats: ['unique-name'], parent: false },
        { id: 'fixture.link', operation: 'link-ado-parent', parameters: { project: 'project', id: 'id', parentId: 'parentId', relation: 'relation' },
          fixed: {}, relation: 'System.LinkTypes.Hierarchy-Reverse' },
        { id: 'fixture.read-effect', operation: 'read-effect', parameters: { project: 'project', id: 'id' }, fixed: {} },
      ];
      return capabilities.map(capability => ({ ...capability, connectionId: connection.id }));
    },
    async call(capability: any, args: any, root: string) {
      const path = join(root, 'fixture-calls.json'), calls = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
      let result;
      if (capability.operation === 'process') result = {
        revision: 12, complete: true, levels: [{ id: 'requirements', types: ['User Story'] }, { id: 'tasks', types: ['Task'] }],
        types: [{ name: 'User Story', kind: 'parent', parent: { required: false, allowedTypes: [] }, requiredFields: [] },
          { name: 'Task', kind: 'task', parent: { required: false, allowedTypes: ['User Story'] }, requiredFields: ['Custom.Cost'] }],
        areas: ['Storage\\Team'], iterations: ['Storage\\Sprint 1'],
      };
      else if (capability.operation === 'page') result = { items: [item], end: 'complete', nextCursor: null };
      else if (capability.operation === 'items') {
        if (![81, 82].includes(args.id)) throw new Error('Read only the exact selected item');
        result = { complete: true, items: [args.id === 81 ? item : { ...item, id: 82, title: 'Owned existing',
          assignee: 'owner@example.test', assignedToMe: true }] };
      }
      else if (capability.operation === 'current-user') {
        if (args.operation !== 'authenticated-current-principal') throw new Error('Wrong identity operation');
        calls.currentUser = args;
        result = { scheme: 'ado-subject-descriptor', id: 'immutable-owner', assignment: { format: 'unique-name', value: 'owner@example.test' } };
      } else if (capability.operation === 'create-ado-work') {
        if (!Array.isArray(args.fields) || args.type !== 'Task') throw new Error('The actual tool accepts a name/value array and exact type');
        calls.create = args;
        calls.createCount = (calls.createCount ?? 0) + 1;
        result = { ...item, id: 96, type: 'Task', title: 'Owned repair', assignee: 'owner@example.test', assignedToMe: true, fields: { 'Custom.Cost': 3 } };
        atomicJson(join(root, 'fixture-provider-item.json'), result);
      } else if (capability.operation === 'link-ado-parent') {
        if (args.id !== 96 || args.parentId !== 81 || args.relation !== 'System.LinkTypes.Hierarchy-Reverse') throw new Error('Wrong actual parent link');
        calls.link = args;
        result = { ...item, id: 96, type: 'Task', title: 'Owned repair', parentId: 81,
          assignee: 'owner@example.test', assignedToMe: true, fields: { 'Custom.Cost': 3 } };
        atomicJson(join(root, 'fixture-provider-item.json'), result);
      } else if (capability.operation === 'read-effect') {
        if (args.id !== 96) throw new Error('Never reconcile by title');
        result = JSON.parse(readFileSync(join(root, 'fixture-provider-item.json'), 'utf8'));
      } else throw new Error('Unsupported operation');
      atomicJson(path, calls);
      return { connection, scope, observedAt: new Date().toISOString(), nativeCallId: `fixture-${capability.operation}`, result };
    },
    normalize(capability: any, call: any) {
      return ['create-ado-work', 'link-ado-parent', 'read-effect'].includes(capability.operation)
        ? { item: call.result, assignedIdentity: { scheme: 'ado-subject-descriptor', id: 'immutable-owner' } }
        : call.result;
    },
  },
};
