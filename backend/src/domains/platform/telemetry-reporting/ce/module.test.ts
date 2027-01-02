import { describe, expect, test, vi } from "vitest";

import { buildTelemetryReporting } from "./testing/build-telemetry-reporting";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const PKI = "telemetry-pki-org-usage";
const PAM = "telemetry-pam-org-usage";
const GATEWAY = "telemetry-gateway-org-usage";
const INSTANCE_STATS = "telemetry-instance-stats";

describe("TelemetryReportingModule.start", () => {
  test.each([
    { isInfisicalCloud: true, isProductionMode: true, isTelemetryEnabled: true, registered: [PKI, PAM, GATEWAY] },
    { isInfisicalCloud: false, isProductionMode: true, isTelemetryEnabled: true, registered: [PKI, INSTANCE_STATS] },
    { isInfisicalCloud: true, isProductionMode: false, isTelemetryEnabled: true, registered: [] },
    { isInfisicalCloud: false, isProductionMode: false, isTelemetryEnabled: true, registered: [] },
    { isInfisicalCloud: true, isProductionMode: true, isTelemetryEnabled: false, registered: [] },
    { isInfisicalCloud: false, isProductionMode: true, isTelemetryEnabled: false, registered: [] }
  ])(
    "should register $registered with Cloud $isInfisicalCloud, production $isProductionMode, telemetry $isTelemetryEnabled",
    ({ registered, ...config }) => {
      // Setup
      const { module, crons } = buildTelemetryReporting({ config });

      // Action
      module.start();

      // Assert
      expect(crons.map(({ name }) => name)).toEqual(registered);
    }
  );
});
