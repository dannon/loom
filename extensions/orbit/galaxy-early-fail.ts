/**
 * Pure mapped-collection early-fail detector and invocation failing alert enricher.
 *
 * Groups mapped tool-run cohorts strictly by authoritative submission identity
 * `(normalizeServerUrl(galaxyServerUrl), historyId ?? "", attemptId)` -- never
 * by heuristic anchor/tool/timestamp bucketing -- and emits warn-and-offer
 * alerts (`autoCancel: false`) so Orbit never cancels Galaxy runs without
 * explicit user confirmation.
 *
 * Zero third-party imports, zero Node builtins, zero Node-only globals.
 */

import { normalizeGalaxyUrl } from "../../shared/galaxy-url.js";

export interface CohortJobInput {
  jobId: string;
  status: "in_progress" | "completed" | "failed" | "cancelled" | "skipped";
  attemptId?: string;
  galaxyServerUrl?: string;
  historyId?: string;
  notebookAnchor?: string;
  toolId?: string;
  label?: string;
}

export interface EarlyFailAlert {
  cohortKey: string;
  kind: "invocation" | "job_cohort";
  id: string;
  label: string;
  notebookAnchor?: string;
  failedCount: number;
  activeCount: number;
  completedCount: number;
  totalCount: number;
  sampleFailedIds: string[];
  activeJobIds?: string[];
  autoCancel: false;
  cancelOffer: string;
}

const DEFAULT_MIN_COHORT_SIZE = 3;
const DEFAULT_MIN_FAILED = 2;
const MAX_SAMPLE_IDS = 6;
const MAX_ALERT_LABEL_CHARS = 120;

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\r\n\t\u0000-\u001f\u007f-\u009f]+/g;
const AUTO_FOLLOW_UP_MARKER_RE = /\[Orbit automatic Galaxy follow-up\]/gi;

function sanitizeAlertText(raw: string, maxChars = MAX_ALERT_LABEL_CHARS): string {
  const cleaned = raw
    .replace(ANSI_ESCAPE_RE, "")
    .replace(CONTROL_CHARS_RE, " ")
    .replace(/`{3,}/g, "'''")
    .replace(AUTO_FOLLOW_UP_MARKER_RE, "[Orbit follow-up marker]")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, Math.max(0, maxChars - 3))}...`;
}

function normalizeServerUrl(url: string | undefined): string {
  if (!url) return "";
  return normalizeGalaxyUrl(url).toLowerCase();
}

/**
 * Detect mid-flight early failures across mapped-over `run_tool` job cohorts.
 *
 * Only jobs carrying an authoritative `attemptId` (stamped by submission capture)
 * are grouped; blocks without `attemptId` are skipped rather than fuzzily bucketed.
 */
export function detectJobCohortEarlyFailures(
  jobs: readonly CohortJobInput[],
  opts?: { minCohortSize?: number; minFailed?: number },
): EarlyFailAlert[] {
  const minCohortSize = opts?.minCohortSize ?? DEFAULT_MIN_COHORT_SIZE;
  const minFailed = opts?.minFailed ?? DEFAULT_MIN_FAILED;

  interface CohortBucket {
    attemptId: string;
    historyId: string;
    byJobId: Map<string, CohortJobInput>;
  }

  const cohorts = new Map<string, CohortBucket>();

  for (const job of jobs) {
    const attemptId = job.attemptId?.trim();
    const jobId = job.jobId?.trim();
    if (!attemptId || !jobId) continue;

    const server = normalizeServerUrl(job.galaxyServerUrl);
    const historyId = job.historyId?.trim() ?? "";
    const groupKey = `${server}\0${historyId}\0${attemptId}`;

    let bucket = cohorts.get(groupKey);
    if (!bucket) {
      bucket = { attemptId, historyId, byJobId: new Map() };
      cohorts.set(groupKey, bucket);
    }
    bucket.byJobId.set(jobId, job);
  }

  const alerts: EarlyFailAlert[] = [];

  for (const bucket of cohorts.values()) {
    const uniqueJobs = [...bucket.byJobId.values()];
    const totalCount = uniqueJobs.length;
    if (totalCount < minCohortSize) continue;

    const failedIds: string[] = [];
    const activeJobIds: string[] = [];
    let completedCount = 0;
    let label = "";
    let notebookAnchor: string | undefined;

    for (const job of uniqueJobs) {
      if (!label) label = job.label?.trim() || job.toolId?.trim() || "";
      if (!notebookAnchor && job.notebookAnchor?.trim()) {
        notebookAnchor = job.notebookAnchor.trim();
      }
      if (job.status === "failed") failedIds.push(job.jobId.trim());
      else if (job.status === "in_progress") activeJobIds.push(job.jobId.trim());
      else if (job.status === "completed") completedCount++;
    }

    const failedCount = failedIds.length;
    const activeCount = activeJobIds.length;
    if (activeCount <= 0) continue;

    const meetsSmallCohortRule =
      opts?.minFailed === undefined && totalCount === 3 && failedCount >= 1 && activeCount >= 2;
    if (failedCount < minFailed && !meetsSmallCohortRule) continue;

    const sampleFailedIds = failedIds.slice(0, MAX_SAMPLE_IDS);
    const sampleActivePreview = activeJobIds
      .slice(0, MAX_SAMPLE_IDS)
      .map((id) => sanitizeAlertText(id, 64))
      .join(", ");
    const remainingActiveSuffix =
      activeJobIds.length > MAX_SAMPLE_IDS
        ? ` (+${activeJobIds.length - MAX_SAMPLE_IDS} more)`
        : "";
    const safeHistory = bucket.historyId ? sanitizeAlertText(bucket.historyId, 64) : "";
    const historyPart = safeHistory ? ` in Galaxy history ${safeHistory}` : "";
    const safeAttemptId = sanitizeAlertText(bucket.attemptId, 64);
    const displayLabel = sanitizeAlertText(label || bucket.attemptId);

    const cancelOffer =
      `${failedCount} of ${totalCount} mapped jobs in "${displayLabel}" (attempt ${safeAttemptId}${historyPart}) ` +
      `have already failed while ${activeCount} are still running (active job IDs: ${sampleActivePreview}${remainingActiveSuffix}). ` +
      `Never auto-cancel running jobs -- diagnose the failed jobs first and ask the user to confirm before cancelling any remaining jobs.`;

    alerts.push({
      cohortKey: `job_cohort:${bucket.attemptId}`,
      kind: "job_cohort",
      id: bucket.attemptId,
      label: displayLabel,
      ...(notebookAnchor ? { notebookAnchor } : {}),
      failedCount,
      activeCount,
      completedCount,
      totalCount,
      sampleFailedIds,
      activeJobIds,
      autoCancel: false,
      cancelOffer,
    });
  }

  return alerts;
}

/**
 * Enrich an existing mid-flight `"failing"` workflow invocation event with
 * warn-and-offer-cancel metadata rather than emitting a duplicate alert channel.
 */
export function enrichInvocationFailingAlert(inv: {
  invocationId: string;
  label: string;
  notebookAnchor?: string;
  failedCount: number;
  activeCount: number;
  completedCount: number;
  totalCount: number;
  sampleFailedIds?: string[];
}): EarlyFailAlert | null {
  if (inv.failedCount <= 0 || inv.activeCount <= 0) return null;

  const displayLabel = sanitizeAlertText(inv.label || inv.invocationId);
  const safeInvId = sanitizeAlertText(inv.invocationId, 64);
  const cancelOffer =
    `${inv.failedCount} of ${inv.totalCount} jobs in workflow "${displayLabel}" (invocation ${safeInvId}) ` +
    `have already failed while ${inv.activeCount} are still active. ` +
    `Do not cancel automatically -- report the failure diagnosis and ask the user to confirm before calling cancel_workflow_invocation.`;

  return {
    cohortKey: `invocation:${inv.invocationId}`,
    kind: "invocation",
    id: inv.invocationId,
    label: displayLabel,
    ...(inv.notebookAnchor?.trim() ? { notebookAnchor: inv.notebookAnchor.trim() } : {}),
    failedCount: inv.failedCount,
    activeCount: inv.activeCount,
    completedCount: inv.completedCount,
    totalCount: inv.totalCount,
    sampleFailedIds: inv.sampleFailedIds ? inv.sampleFailedIds.slice(0, MAX_SAMPLE_IDS) : [],
    autoCancel: false,
    cancelOffer,
  };
}
