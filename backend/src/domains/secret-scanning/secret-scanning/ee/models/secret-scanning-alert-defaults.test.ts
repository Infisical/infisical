import { SECRET_SCANNING_DEFAULT_ALERTS, SECRET_SCANNING_RESOURCE_TYPE } from "./secret-scanning-alert-defaults";

describe("SECRET_SCANNING_DEFAULT_ALERTS", () => {
  // Stored alerts and old pods use these values, so a change to one is a breaking change.
  test("should keep the event keys and names stored alerts have", () => {
    expect(SECRET_SCANNING_RESOURCE_TYPE).toBe("secret-scanning.data-source");
    expect(SECRET_SCANNING_DEFAULT_ALERTS).toEqual([
      { eventType: "secret-scanning.data-source.secrets-detected", name: "Secrets detected" },
      { eventType: "secret-scanning.data-source.scan-failed", name: "Secret scanning failed" }
    ]);
  });
});
