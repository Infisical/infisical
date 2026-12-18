import { describe, expect, test } from "vitest";

import { PamAccountType } from "../pam/pam-enums";
import { gatewayRunsWebAccess, SESSION_HANDLERS } from "./pam-session-handlers";

describe("gatewayRunsWebAccess", () => {
  test.each([
    [{ capabilities: { pamWebAccess: true } }, true],
    [{ capabilities: { pamWebAccess: false } }, false],
    [{ capabilities: { pamWebAccess: "true" } }, false],
    [{ capabilities: {} }, false],
    [{ capabilities: null }, false],
    [{}, false],
    [null, false],
    [undefined, false]
  ])("%j runs web access: %s", (gateway, expected) => {
    expect(gatewayRunsWebAccess(gateway)).toBe(expected);
  });
});

describe("SESSION_HANDLERS", () => {
  test("sends a gateway advertising pamWebAccess only the types its worker runs", () => {
    const onGateway = Object.entries(SESSION_HANDLERS)
      .filter(([, entry]) => entry?.runsOnGateway)
      .map(([accountType]) => accountType)
      .sort();

    expect(onGateway).toEqual(
      [
        PamAccountType.ClickHouse,
        PamAccountType.CockroachDB,
        PamAccountType.MsSQL,
        PamAccountType.MySQL,
        PamAccountType.Postgres,
        PamAccountType.Redis,
        PamAccountType.SSH,
        PamAccountType.Snowflake
      ].sort()
    );
  });
});
