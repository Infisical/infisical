import { describe, expect, test } from "vitest";

import {
  actorContext,
  actorOrg,
  identityPrincipal,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";

import { assertNotDisablingSelf, DISABLE_SELF } from "./identity-plan-rules";

const IDENTITY_ID = "0f1e2d3c-4b5a-4968-8776-655443322110";

const identityActor = () =>
  actorContext({ principal: identityPrincipal({ id: IDENTITY_ID }), org: actorOrg({ id: "org-1" }) });

describe("assertNotDisablingSelf", () => {
  test("refuses an identity disabling itself, whatever the case of the ID", () => {
    expect(() => assertNotDisablingSelf(identityActor(), IDENTITY_ID, true)).toThrow(DISABLE_SELF);
    expect(() => assertNotDisablingSelf(identityActor(), IDENTITY_ID.toUpperCase(), true)).toThrow(DISABLE_SELF);
  });

  test("allows enabling, another identity, and a user acting on any identity", () => {
    expect(() => assertNotDisablingSelf(identityActor(), IDENTITY_ID, false)).not.toThrow();
    expect(() => assertNotDisablingSelf(identityActor(), "11111111-2222-4333-8444-555555555555", true)).not.toThrow();
    const userActor = actorContext({ principal: userPrincipal(), org: actorOrg({ id: "org-1" }) });
    expect(() => assertNotDisablingSelf(userActor, IDENTITY_ID, true)).not.toThrow();
  });
});
