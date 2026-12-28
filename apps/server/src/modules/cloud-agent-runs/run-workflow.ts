import { randomUUID } from 'node:crypto';
import {
  DeliveryKind,
  PhaseGate,
  type ReleaseScope,
  RepositoryMode,
  WORKFLOW_ID_PATTERN,
  type WorkflowShape,
  WorkflowShapeSchema,
} from '@coredoc/core/agent-runner';
import { z } from 'zod';
import type { AgentRunSettings, CloudAgentRun } from '../../generated/prisma/client.js';

type RunWorkflow = Pick<CloudAgentRun, 'workflowShape'>;

const statusName = z.string().trim().min(1).max(255);
const issueTypeNames = z.array(z.string().trim().min(1).max(255)).min(1).max(10);

/**
 * An issue of one of these types in this Jira status starts a run of the workflow. With `children`,
 * a child issue of one of its types entering its status starts a run on the child's parent, which
 * moves to `parentStatus` while children are left to release and to `status` when none is.
 */
export const WorkflowTriggersSchema = z.record(
  z.string().regex(WORKFLOW_ID_PATTERN),
  z.strictObject({
    status: statusName,
    issueTypes: issueTypeNames,
    children: z
      .strictObject({ status: statusName, issueTypes: issueTypeNames, parentStatus: statusName.optional() })
      .optional(),
  }),
);
export type WorkflowTrigger = z.infer<typeof WorkflowTriggersSchema>[string];

/** `since` is when the trigger was saved as it is now; the server sets it, and looks no further back. */
export type StoredWorkflowTrigger = WorkflowTrigger & { since?: string };

const StoredWorkflowTriggersSchema = z.record(
  z.string().regex(WORKFLOW_ID_PATTERN),
  z.object({
    status: z.string().min(1).max(255),
    issueTypes: z.array(z.string().min(1).max(255)).min(1).max(10),
    children: z
      .object({
        status: z.string().min(1).max(255),
        issueTypes: z.array(z.string().min(1).max(255)).min(1).max(10),
        parentStatus: z.string().min(1).max(255).optional(),
      })
      .optional(),
    since: z.iso.datetime().optional(),
  }),
);

type TriggerSettings = Pick<AgentRunSettings, 'workflowTriggers'> | null | undefined;

/** Stored triggers that do not parse start nothing. */
export function workflowTriggersOf(settings: TriggerSettings): Record<string, StoredWorkflowTrigger> {
  const parsed = StoredWorkflowTriggersSchema.safeParse(settings?.workflowTriggers);
  return parsed.success ? parsed.data : {};
}

/** A trigger saved unchanged keeps its `since`; a new or changed one starts looking from `at`. */
export function storedWorkflowTriggers(
  saved: Record<string, WorkflowTrigger>,
  current: Record<string, StoredWorkflowTrigger>,
  at: Date,
): Record<string, StoredWorkflowTrigger> {
  return Object.fromEntries(
    Object.entries(saved).map(([id, { status, issueTypes, children }]) => {
      const before = current[id];
      const childrenOf = (trigger: WorkflowTrigger) =>
        trigger.children
          ? [trigger.children.status, trigger.children.issueTypes, trigger.children.parentStatus ?? null]
          : null;
      const unchanged =
        before?.since !== undefined &&
        before.status === status &&
        JSON.stringify(before.issueTypes) === JSON.stringify(issueTypes) &&
        JSON.stringify(childrenOf(before)) === JSON.stringify(childrenOf({ status, issueTypes, children }));
      return [
        id,
        { status, issueTypes, ...(children ? { children } : {}), since: unchanged ? before.since : at.toISOString() },
      ];
    }),
  );
}

/**
 * The status a run a child's status started moves its issue to when it starts: the trigger's own
 * status for a final review, `children.parentStatus` for a partial one. Null for a review of an
 * issue without a parent, which names no stories: its own status is what started it.
 */
export function releaseStartedStatus(settings: TriggerSettings, workflow: string, scope: ReleaseScope | null) {
  const trigger = workflowTriggersOf(settings)[workflow];
  if (!trigger?.children || !scope || scope.issueKeys.length === 0) return null;
  return scope.mode === 'final' ? trigger.status : (trigger.children.parentStatus ?? null);
}

/**
 * The configured status a run's event moves its issue to, or null. A workflow that starts from a
 * status moves nothing: there the status is how people tell the run to start, and a run that moved
 * it would take the issue out of the status people put it in.
 */
export function issueStatusFor(
  settings: TriggerSettings,
  workflow: string,
  status: string | null | undefined,
): string | null {
  return status && !Object.hasOwn(workflowTriggersOf(settings), workflow) ? status : null;
}

/** The shape the run started with; a row that fails to parse is corrupt and fails loudly. */
export function workflowOf(run: RunWorkflow): WorkflowShape {
  return WorkflowShapeSchema.parse(run.workflowShape);
}

export function firstPhase(shape: WorkflowShape): string {
  return shape.phases[0]!.id;
}

/** The phase that ends with the run's result. */
export function finalPhase(shape: WorkflowShape): string {
  return shape.phases.at(-1)!.id;
}

/** True for a phase that ends with a proposal for a person; false for the final phase and for delivery. */
export function isGatedPhase(run: RunWorkflow, phase: string): boolean {
  return workflowOf(run).phases.find((candidate) => candidate.id === phase)?.gate === PhaseGate.Acceptance;
}

/** False for a last phase a person accepts: its accepted proposal ends the run, and it is a gated phase throughout. */
export function isFinalPhase(run: RunWorkflow, phase: string): boolean {
  return finalPhase(workflowOf(run)) === phase && !isGatedPhase(run, phase);
}

/** Null after the last phase. */
export function phaseAfter(run: RunWorkflow, phase: string): string | null {
  const { phases } = workflowOf(run);
  return phases[phases.findIndex((candidate) => candidate.id === phase) + 1]?.id ?? null;
}

export function usesRepositories(run: RunWorkflow): boolean {
  return workflowOf(run).repositories !== RepositoryMode.None;
}

export function deliversPullRequests(run: RunWorkflow): boolean {
  return workflowOf(run).delivery === DeliveryKind.PullRequest;
}

export function newSessionIds(shape: WorkflowShape): Record<string, string> {
  return Object.fromEntries(shape.phases.map((phase) => [phase.id, randomUUID()]));
}

/** Null for a phase the run's workflow does not have. */
export function sessionIdOf(run: Pick<CloudAgentRun, 'sessionIds'>, phase: string): string | null {
  const ids = run.sessionIds as Record<string, unknown> | null;
  const id = ids?.[phase];
  return typeof id === 'string' ? id : null;
}
