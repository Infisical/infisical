import { auditLogStreamAlertProviderFactory } from "./audit-log-stream-alert-provider";

describe("auditLogStreamAlertProviderFactory description", () => {
  // This product's alert form saved descriptions that were never sent, so sending them would be a surprise.
  test("never sends the alert's description", () => {
    // Construction reads no dependency, so empty deps are enough to inspect the declared fields.
    const provider = auditLogStreamAlertProviderFactory({} as never);

    expect(provider.resourceType).toBe("audit-log.stream");
    expect(provider.sendsAlertDescription).toBeFalsy();
  });
});
