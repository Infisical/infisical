import { RuleViolationError } from "@app/domains/lib/errors";
import { GatewayConfigNotFoundError } from "@app/domains/platform/gateway/ce/module";

import { getPamPlatformConnectionDetails, PAM_GATEWAY_UNREACHABLE_MESSAGE } from "./pam-gateway-fns";

const input = { gatewayId: "gateway-1", targetHost: "db.internal", targetPort: 5432 };

describe("getPamPlatformConnectionDetails", () => {
  test("refuses an org that never connected a gateway without naming the org", async () => {
    // Arrange
    const service = {
      getPlatformConnectionDetailsByGatewayId: vi.fn().mockRejectedValue(new GatewayConfigNotFoundError("org-1"))
    };

    // Act
    const result = getPamPlatformConnectionDetails(service, input);

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(PAM_GATEWAY_UNREACHABLE_MESSAGE);
  });

  test("rethrows any other error unchanged", async () => {
    // Arrange
    const original = new Error("relay down");
    const service = { getPlatformConnectionDetailsByGatewayId: vi.fn().mockRejectedValue(original) };

    // Act
    const result = getPamPlatformConnectionDetails(service, input);

    // Assert
    await expect(result).rejects.toBe(original);
  });
});
