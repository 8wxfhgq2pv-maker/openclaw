import { expect, it } from "vitest";
import {
  computeCronAdmissionBusyRetryDelayMs,
  CRON_ADMISSION_BUSY_RETRY_CAP_JITTER,
  CRON_ADMISSION_BUSY_RETRY_INITIAL_MS,
  CRON_ADMISSION_BUSY_RETRY_MAX_MS,
} from "./admission-deferred.js";

it("keeps early busy-retry steps exact before the five-minute cap", () => {
  expect([1, 2, 3, 4].map((attempts) => computeCronAdmissionBusyRetryDelayMs(attempts))).toEqual([
    CRON_ADMISSION_BUSY_RETRY_INITIAL_MS,
    60_000,
    120_000,
    240_000,
  ]);
});

it("varies the capped busy-retry delay so a deferred job can reach an idle gap", () => {
  const period = CRON_ADMISSION_BUSY_RETRY_MAX_MS;
  const busyMs = 150_000;
  const phase = 8_000;
  const floor = Math.round(
    CRON_ADMISSION_BUSY_RETRY_MAX_MS * (1 - CRON_ADMISSION_BUSY_RETRY_CAP_JITTER),
  );

  expect((phase + CRON_ADMISSION_BUSY_RETRY_MAX_MS) % period).toBeLessThan(busyMs);

  const cappedDelays = [0, 0.25, 0.5, 0.75, 1].map((draw) =>
    computeCronAdmissionBusyRetryDelayMs(5, () => draw),
  );
  expect(new Set(cappedDelays).size).toBeGreaterThan(1);
  expect(cappedDelays.every((delay) => delay >= floor && delay <= CRON_ADMISSION_BUSY_RETRY_MAX_MS)).toBe(
    true,
  );
  expect(cappedDelays.some((delay) => (phase + delay) % period >= busyMs)).toBe(true);
});
