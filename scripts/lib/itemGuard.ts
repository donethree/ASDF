import { artifactPath } from './artifacts.ts';
import { withDirectoryGuard } from './localState.ts';

// Short filesystem serialization, never a session-authority lock.
export function withItemGuard<T>(id: number, action: () => T): T {
  return withDirectoryGuard(artifactPath(id, '.operation-guard'), action);
}
