import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { DEFAULT_WORKFLOW_ID, type ReleaseScope } from '@coredoc/core/agent-runner';
import { PrismaService } from '../../database/prisma.service.js';
import type { AgentRunSettings } from '../../generated/prisma/client.js';
import type { JiraClient, JiraIssue } from '../delivery/jira-client.js';
import { CloudAgentRunAvailability } from './cloud-agent-run-availability.service.js';
import { jqlString } from './cloud-agent-run-issue-reader.js';
import { CloudAgentRunJiraConnector } from './cloud-agent-run-jira-connector.js';
import { CloudAgentRunSettingsService } from './cloud-agent-run-settings.service.js';
import { CloudAgentRunService, type TriggeredIssue } from './cloud-agent-run.service.js';
import { sameStatusName } from './jira-outcome.js';
import { isWholeReview, uncoveredStories } from './release-scope.js';
import { isTerminalRunStatus, RunTrigger } from './run-states.js';
import { CLOUD_AGENT_RUNS_CLOCK, type Clock, systemClock } from './run-store.js';
import { type StoredWorkflowTrigger, workflowTriggersOf } from './run-workflow.js';

/** `id` and `key` come with every search result. */
const TRIGGER_FIELDS = ['summary', 'labels', 'issuetype', 'status', 'updated'];
/** A trigger's search is read in batches of at most this many 100-issue pages. */
const TRIGGER_MAX_PAGES = 5;
/** Batches one tick reads for one trigger; past them the rest waits, and the log says so. */
const TRIGGER_MAX_BATCHES = 4;

/** Never issued without the project clause. */
function inProjects(projectKeys: readonly string[]): string {
  if (projectKeys.length === 0) throw new Error('trigger search needs a project key');
  return `project in (${projectKeys.map(jqlString).join(', ')})`;
}

export function triggerJql(projectKeys: readonly string[], label: string): string {
  return `${inProjects(projectKeys)} AND labels = ${jqlString(label)} AND updated >= "-1d" ORDER BY created ASC`;
}

const MINUTES_PER_DAY = 24 * 60;
/**
 * How far back a status trigger looks for issues that entered its status. Longer than a run stays
 * open under the default limits: an issue whose run could not be created (another workflow's run
 * was open on it) is still found when that run has ended.
 */
const STATUS_TRIGGER_MAX_DAYS = 30;

/**
 * Issues that entered the status since the trigger was saved, newest first, so the page cap never
 * hides one that just arrived. Never further back than that: saving a trigger starts no runs for
 * issues already sitting in the status.
 */
export function statusTriggerJql(projectKeys: readonly string[], trigger: StoredWorkflowTrigger, now: Date): string {
  const types = trigger.issueTypes.map(jqlString).join(', ');
  const status = jqlString(trigger.status);
  const saved = trigger.since ? Date.parse(trigger.since) : Number.NaN;
  const minutes = Number.isFinite(saved)
    ? Math.min(STATUS_TRIGGER_MAX_DAYS * MINUTES_PER_DAY, Math.max(1, Math.ceil((now.getTime() - saved) / 60_000)))
    : MINUTES_PER_DAY;
  return `${inProjects(projectKeys)} AND issuetype in (${types}) AND status = ${status} AND status CHANGED TO ${status} AFTER "-${minutes}m" ORDER BY updated DESC`;
}

function asTriggeredIssue(item: Record<string, unknown>): TriggeredIssue | null {
  const fields = (item.fields ?? {}) as { summary?: unknown; labels?: unknown };
  if (typeof item.id !== 'string' || typeof item.key !== 'string') return null;
  const labels = Array.isArray(fields.labels) ? fields.labels.filter((l): l is string => typeof l === 'string') : [];
  const summary = typeof fields.summary === 'string' && fields.summary !== '' ? fields.summary : null;
  return { id: item.id, key: item.key, summary, labels };
}

/** The parent as a child's search result names it. Jira sends no labels with it, so its run starts without seeds. */
function asParentIssue(item: Record<string, unknown>): TriggeredIssue | null {
  const parent = (item.fields as { parent?: unknown } | undefined)?.parent;
  return parent && typeof parent === 'object' ? asTriggeredIssue(parent as Record<string, unknown>) : null;
}

/** The search result's parent carries no project field; an issue key is its project's key, a dash and a number. */
function projectOfKey(issueKey: string): string {
  return issueKey.slice(0, issueKey.lastIndexOf('-'));
}

/** Jira sends a parent's status with it in a child's search result. */
function parentStatusOf(item: Record<string, unknown>): string | null {
  const name = (item.fields as { parent?: { fields?: { status?: { name?: unknown } } } } | undefined)?.parent?.fields
    ?.status?.name;
  return typeof name === 'string' ? name : null;
}

@Injectable()
export class CloudAgentRunTrigger {
  private readonly logger = new Logger(CloudAgentRunTrigger.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: CloudAgentRunSettingsService,
    private readonly availability: CloudAgentRunAvailability,
    private readonly jira: CloudAgentRunJiraConnector,
    private readonly runs: CloudAgentRunService,
    @Optional() @Inject(CLOUD_AGENT_RUNS_CLOCK) private readonly now: Clock = systemClock,
  ) {}

  async tick(workspaceId: string): Promise<void> {
    const settings = await this.settings.get(workspaceId);
    if (!settings.enabled) return;
    const availability = await this.availability.check(workspaceId, settings);
    // Queued runs stay queued while unavailable; settings and the list page show why.
    if (!availability.available) return;
    await this.runs.promote(workspaceId, settings);

    const runOwnerId = settings.runOwnerId;
    if (!availability.trigger.ready || !runOwnerId) return;
    const jira = await this.jira.state(workspaceId);
    if (jira.status !== 'active' || jira.projectKeys.length === 0) return;

    const owned = { ...settings, runOwnerId };
    const client = this.jira.client(jira.connector);
    const start = (
      jql: string,
      workflowId: string,
      trigger: RunTrigger.JiraLabel | RunTrigger.JiraStatus,
      releaseScope: ReleaseScope | null = null,
    ) => this.startFound(workspaceId, owned, jira.connector.id, client, jql, workflowId, trigger, releaseScope);

    await start(triggerJql(jira.projectKeys, settings.triggerLabel), DEFAULT_WORKFLOW_ID, RunTrigger.JiraLabel);
    for (const [workflowId, trigger] of Object.entries(workflowTriggersOf(settings))) {
      // A status or issue type Jira does not know fails this trigger's search on every tick; the
      // other workflows' triggers still run, and so does this workflow's other search.
      if (trigger.children) {
        try {
          await this.startForChildren(workspaceId, owned, jira, client, workflowId, {
            ...trigger,
            children: trigger.children,
          });
        } catch (error) {
          this.logger.error(
            `The child trigger of workflow "${workflowId}" failed in workspace ${workspaceId}: ${(error as Error).message}`,
          );
        }
      }
      try {
        await start(
          statusTriggerJql(jira.projectKeys, trigger, this.now()),
          workflowId,
          RunTrigger.JiraStatus,
          // Where stories start partial reviews, the issue's own status starts the review of all of it.
          trigger.children ? { mode: 'final', issueKeys: [] } : null,
        );
      } catch (error) {
        this.logger.error(
          `The status trigger of workflow "${workflowId}" failed in workspace ${workspaceId}: ${(error as Error).message}`,
        );
      }
    }
  }

  private async startFound(
    workspaceId: string,
    settings: AgentRunSettings & { runOwnerId: string },
    connectorId: string,
    client: JiraClient,
    jql: string,
    workflowId: string,
    trigger: RunTrigger.JiraLabel | RunTrigger.JiraStatus,
    releaseScope: ReleaseScope | null,
  ): Promise<void> {
    await this.eachBatch(workspaceId, client, jql, TRIGGER_FIELDS, workflowId, async (items) => {
      const issues = items.map(asTriggeredIssue).filter((issue): issue is TriggeredIssue => issue !== null);

      // The label or the status stays on an issue after its run, so most hits already had one;
      // skip those before the per-issue work. Creation re-checks under the lock.
      const known = new Set(
        issues.length === 0
          ? []
          : (
              await this.prisma.cloudAgentRun.findMany({
                where: { workspaceId, workflow: workflowId, jiraIssueId: { in: issues.map((issue) => issue.id) } },
                select: { jiraIssueId: true, releaseScope: true },
              })
            )
              // Partial reviews of an issue's stories leave the review of the issue itself to come.
              .filter(isWholeReview)
              .map((run) => run.jiraIssueId),
      );
      for (const issue of issues) {
        if (known.has(issue.id)) continue;
        await this.runs.createFromJira(workspaceId, settings, connectorId, issue, workflowId, trigger, releaseScope);
      }
    });
  }

  /**
   * Children that entered the child status start one run on their parent for those no earlier review
   * covers; a child without a parent starts it on itself. Nothing starts while a run is open on the
   * parent: the children it does not name are found again when it has ended.
   */
  private async startForChildren(
    workspaceId: string,
    settings: AgentRunSettings & { runOwnerId: string },
    jira: { connector: { id: string }; projectKeys: string[] },
    client: JiraClient,
    workflowId: string,
    trigger: StoredWorkflowTrigger & { children: NonNullable<StoredWorkflowTrigger['children']> },
  ): Promise<void> {
    const { children } = trigger;
    const jql = statusTriggerJql(jira.projectKeys, { ...children, since: trigger.since }, this.now());
    const parents = new Map<string, { issue: TriggeredIssue; stories: string[]; status: string | null }>();
    const projects = new Set(jira.projectKeys);
    await this.eachBatch(workspaceId, client, jql, [...TRIGGER_FIELDS, 'parent'], workflowId, async (items) => {
      for (const item of items) {
        const story = asTriggeredIssue(item);
        if (!story) continue;
        const parent = asParentIssue(item);
        // The search is limited to the connector's projects, but a child's parent may live in another
        // one: a run there would read and move an issue the workspace never gave the connector.
        if (parent && !projects.has(projectOfKey(parent.key))) continue;
        const group = parents.get((parent ?? story).id) ?? {
          issue: parent ?? story,
          stories: [],
          status: parent ? parentStatusOf(item) : null,
        };
        if (parent) group.stories.push(story.key);
        parents.set(group.issue.id, group);
      }
    });
    for (const { issue, stories, status } of parents.values()) {
      const earlier = await this.prisma.cloudAgentRun.findMany({
        where: { workspaceId, jiraIssueId: issue.id },
        select: { workflow: true, releaseScope: true, status: true, finishedAt: true },
      });
      if (earlier.some((run) => !isTerminalRunStatus(run.status))) continue;
      const reviews = earlier.filter((run) => run.workflow === workflowId);
      // An issue without a parent names no stories: its review is of itself, once.
      const issueKeys = uncoveredStories(stories, reviews, this.now());
      if (stories.length === 0 ? reviews.some(isWholeReview) : issueKeys.length === 0) continue;
      // A parent a person already moved to the workflow's status asked for the review of all of it: a
      // partial one would move it back out, and the final review would never start.
      const mode =
        stories.length === 0 ||
        sameStatusName(status, trigger.status) ||
        !(await this.hasChildrenToRelease(client, jira, issue, children))
          ? 'final'
          : 'partial';
      await this.runs.createFromJira(
        workspaceId,
        settings,
        jira.connector.id,
        issue,
        workflowId,
        RunTrigger.JiraChildStatus,
        { mode, issueKeys },
      );
    }
  }

  /** True while a child of the issue is neither in the child status nor done. */
  private async hasChildrenToRelease(
    client: JiraClient,
    jira: { projectKeys: string[] },
    parent: TriggeredIssue,
    children: { status: string },
  ): Promise<boolean> {
    const jql = `${inProjects(jira.projectKeys)} AND parent = ${jqlString(parent.key)} AND status != ${jqlString(children.status)} AND statusCategory != Done`;
    const left = await client.searchIssues(jql, ['status'], { expandChangelog: false, maxPages: 1 });
    return left.items.length > 0;
  }

  /**
   * A search starts at its first match on every tick, so an issue behind more matches than one tick
   * reads would never be reached: the tick reads on, batch by batch, while Jira has more.
   */
  private async eachBatch(
    workspaceId: string,
    client: JiraClient,
    jql: string,
    fields: string[],
    workflowId: string,
    handle: (items: JiraIssue[]) => Promise<void>,
  ): Promise<void> {
    let nextPageToken: string | null = null;
    for (let batch = 0; batch < TRIGGER_MAX_BATCHES; batch++) {
      const found = await client.searchIssues(jql, fields, {
        expandChangelog: false,
        maxPages: TRIGGER_MAX_PAGES,
        ...(nextPageToken ? { nextPageToken } : {}),
      });
      nextPageToken = found.nextPageToken;
      await handle(found.items);
      if (!nextPageToken) return;
    }
    this.logger.warn(
      `The trigger of workflow "${workflowId}" in workspace ${workspaceId} matches more than ${TRIGGER_MAX_BATCHES * TRIGGER_MAX_PAGES * 100} issues; the ones past that were not read in this tick.`,
    );
  }
}
