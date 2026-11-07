// Internal disk seam, deliberately not re-exported from public work APIs.
// It validates a journal projection; it cannot select a route or admit an event.
import { atomicJson } from './localState.ts';
import { internalWorkStore, withLocalWorkGuard, workArtifactPath, type LocalWorkRecord, type WorkContext } from './work.ts';
import { fail } from './util.ts';

export function writeLocalRecord(current: WorkContext, record: LocalWorkRecord): void {
  if (current.ref.kind !== 'local' || record.key !== current.key) fail('ASDF_WORK_INVALID', 'journal projection belongs to another local work identity');
  withLocalWorkGuard(current, () => {
    const before = internalWorkStore.readLocal(current.key);
    if (record.createdAt !== before.createdAt) fail('ASDF_WORK_INVALID', 'local creation identity is immutable');
    internalWorkStore.validateLocal(record, record.key);
    atomicJson(workArtifactPath(current, 'work.json'), record);
  });
}
