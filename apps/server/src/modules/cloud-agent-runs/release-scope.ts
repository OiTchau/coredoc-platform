import { type ReleaseScope, ReleaseScopeSchema } from '@coredoc/core/agent-runner';
import type { CloudAgentRun } from '../../generated/prisma/client.js';
import { RunStatus } from './run-states.js';

/** A failed partial review covers its stories this long; after it they are reviewed again. */
const FAILED_COVERS_MS = 24 * 60 * 60_000;

type ReviewRun = Pick<CloudAgentRun, 'releaseScope' | 'status' | 'finishedAt'>;

export function releaseScopeOf(run: Pick<CloudAgentRun, 'releaseScope'>): ReleaseScope | null {
  const parsed = ReleaseScopeSchema.safeParse(run.releaseScope);
  return parsed.success ? parsed.data : null;
}

/** Every run that is not a partial review reviews its whole issue, a run from before scopes included. */
export function isWholeReview(run: Pick<CloudAgentRun, 'releaseScope'>): boolean {
  return releaseScopeOf(run)?.mode !== 'partial';
}

/**
 * The stories the workflow's runs on their parent have left to review. A whole review covers them
 * all, whatever became of it; a partial one covers the stories it names while it is open, done or
 * cancelled, and for a day after it failed.
 */
export function uncoveredStories(keys: readonly string[], runs: readonly ReviewRun[], now: Date): string[] {
  if (runs.some(isWholeReview)) return [];
  const lapsed = (run: ReviewRun) =>
    run.status === RunStatus.Failed && now.getTime() - (run.finishedAt?.getTime() ?? 0) >= FAILED_COVERS_MS;
  const covered = new Set(runs.filter((run) => !lapsed(run)).flatMap((run) => releaseScopeOf(run)?.issueKeys ?? []));
  return keys.filter((key) => !covered.has(key));
}
