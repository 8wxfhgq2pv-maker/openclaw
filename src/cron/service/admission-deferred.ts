import type { CronJob, CronJobExecutionResult } from "../types.js";

export const CRON_ADMISSION_DEFERRED_RECEIPT_ERROR = "cron: admission deferred";

export const CRON_ADMISSION_BUSY_RETRY_INITIAL_MS = 30_000;
export const CRON_ADMISSION_BUSY_RETRY_MAX_MS = 300_000;
export const CRON_ADMISSION_BUSY_RETRY_CAP_JITTER = 0.2;

// Cap varies downward within five minutes so retries do not phase-lock with common 5m every jobs.
export function computeCronAdmissionBusyRetryDelayMs(
  attempts: number,
  random: () => number = Math.random,
): number {
  const base = Math.min(
    CRON_ADMISSION_BUSY_RETRY_MAX_MS,
    CRON_ADMISSION_BUSY_RETRY_INITIAL_MS * 2 ** Math.min(Math.max(attempts, 1) - 1, 4),
  );
  if (base < CRON_ADMISSION_BUSY_RETRY_MAX_MS) {
    return base;
  }
  return Math.round(
    CRON_ADMISSION_BUSY_RETRY_MAX_MS * (1 - CRON_ADMISSION_BUSY_RETRY_CAP_JITTER * random()),
  );
}

export function hasUnstartedCronAdmission(result: CronJobExecutionResult): boolean {
  return (
    result.status === "skipped" &&
    result.admissionDeferred === true &&
    result.executionStarted === false &&
    result.delivered !== true &&
    result.deliveryAttempted !== true &&
    result.triggerEval === undefined
  );
}

export function isDeferredCronAdmission(
  job: Pick<CronJob, "schedule">,
  result: CronJobExecutionResult,
): boolean {
  return (
    hasUnstartedCronAdmission(result) &&
    (job.schedule.kind === "at" ||
      job.schedule.kind === "every" ||
      job.schedule.kind === "cron" ||
      (job.schedule.kind === "stream" && result.admissionDeferredReason === "busy"))
  );
}
