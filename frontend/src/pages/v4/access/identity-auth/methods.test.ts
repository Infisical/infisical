import { describe, expect, it } from "vitest";

import { IdentityAuthMethod } from "@app/hooks/api/identities/enums";

import { AUTH_METHOD_SPECS } from "./methods";

const universal = AUTH_METHOD_SPECS[IdentityAuthMethod.UNIVERSAL_AUTH];
const ctx = { isUpdate: true, maxTtl: 7_776_000 };

describe("universal auth payload", () => {
  it.each([
    ["1", "h", false],
    ["0", "d", true]
  ])("with a period of %s%s includes TTL and Max TTL: %s", (period, unit, included) => {
    const draft = {
      ...universal.draft(undefined),
      accessTokenTTL: "2",
      accessTokenTTLUnit: "d",
      accessTokenMaxTTL: "1",
      accessTokenMaxTTLUnit: "d",
      accessTokenPeriod: period,
      accessTokenPeriodUnit: unit
    };

    const payload = universal.payload(draft, ctx);

    expect("accessTokenTTL" in payload).toBe(included);
    expect("accessTokenMaxTTL" in payload).toBe(included);
    if (included) {
      expect(payload).toMatchObject({ accessTokenTTL: 172_800, accessTokenMaxTTL: 86_400 });
    }
  });
});
