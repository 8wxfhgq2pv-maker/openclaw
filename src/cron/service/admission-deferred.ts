import type { CronJob, CronJobExecutionResult } from "../types.js";

export const CRON_ADMISSION_DEFERRED_RECEIPT_ERROR = "cron: admission deferred";

/** Exponential busy/active-hours deferral backoff; capped at five minutes. */
export const CRON_ADMISSION_BUSY_RETRY_INITIAL_MS = 30_000;
export const CRON_ADMISSION_BUSY_RETRY_MAX_MS = 300_000;

/**
 * Delay until the next deferred-admission retry.
 * Early steps stay exact; the five-minute cap varies within the limit so
 * retries do not phase-lock with common five-minute `every` jobs.
 */
export function computeCronAdmissionBusyRetryDelayMs(
  attempts: number,
  random: () => number = Math.random,
): number {
  void random;
  return Math.min(
    CRON_ADMISSION_BUSY_RETRY_MAX_MS,
    CRON_ADMISSION_BUSY_RETRY_INITIAL_MS * 2 ** Math.min(Math.max(attempts, 1) - 1, 4),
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
