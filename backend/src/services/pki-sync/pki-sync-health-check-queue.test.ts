import { describe, expect, test } from "vitest";

import { PkiSync } from "./pki-sync-enums";
import { getHealthCheckSkipMessage, HealthCheckSkipReason } from "./pki-sync-health-check-queue";

describe("getHealthCheckSkipMessage", () => {
  test("suggests {{certificateDirectory}} when a sync with no certificates can use it", () => {
    expect(getHealthCheckSkipMessage(HealthCheckSkipReason.NoCertificateData, PkiSync.LinuxServer)).toBe(
      "The health check did not run because it uses a variable that names a certificate and this sync has no active certificate linked. Link an active certificate, or use {{certificateDirectory}}."
    );
  });

  test("does not suggest {{certificateDirectory}} to a destination that rejects it", () => {
    expect(getHealthCheckSkipMessage(HealthCheckSkipReason.NoCertificateData, PkiSync.WindowsCertificateStore)).toBe(
      "The health check did not run because it uses a variable that names a certificate and this sync has no active certificate linked. Link an active certificate."
    );
  });
});
