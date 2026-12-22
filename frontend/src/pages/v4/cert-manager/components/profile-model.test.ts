import { describe, expect, it } from "vitest";

import { IssuerType } from "@app/hooks/api/certificateProfiles/types";
import type { MyRolesSource } from "@app/hooks/api/pkiResourceAccess/pickerList";

import { cloneIssuerOf, emptyDefaults, type ProfileDraft } from "./profile-model";

const draft: ProfileDraft = {
  slug: "web-copy",
  description: "",
  issuerType: IssuerType.CA,
  caId: "ca-old",
  policyId: "policy-old",
  template: "WebServer",
  defaults: emptyDefaults()
};

const firstPage = (prefix: string) =>
  Array.from({ length: 100 }, (_, index) => ({ id: `${prefix}-${index}` }));
const rolesOn = (...ids: string[]): MyRolesSource => ({
  data: { rolesByResourceId: Object.fromEntries(ids.map((id) => [id, "admin"])) }
});
const loading: MyRolesSource = {};
const failed: MyRolesSource = { error: new Error("500") };
const loaded = (roles: MyRolesSource) => ({ offered: firstPage("x"), roles });

describe("cloneIssuerOf: certificate policy", () => {
  const clonePolicy = (policy: { offered: readonly { id: string }[]; roles: MyRolesSource }) =>
    cloneIssuerOf(draft, { ca: loaded(rolesOn("ca-old")), policy });

  it("keeps a policy outside the loaded page when the caller holds a role on it", () => {
    expect(clonePolicy(loaded(rolesOn("policy-old")))?.policyId).toBe("policy-old");
  });

  it("clears a policy outside the loaded page when the caller holds no role on it", () => {
    expect(clonePolicy(loaded(rolesOn("x-1")))?.policyId).toBe("");
  });

  it("keeps a policy inside the loaded page", () => {
    expect(
      clonePolicy({ offered: [...firstPage("x"), { id: "policy-old" }], roles: loading })?.policyId
    ).toBe("policy-old");
  });

  it("waits while the caller's roles load instead of clearing or keeping", () => {
    expect(clonePolicy(loaded(loading))).toBeUndefined();
  });

  it("keeps the policy when the caller's roles failed to load", () => {
    expect(clonePolicy(loaded(failed))?.policyId).toBe("policy-old");
  });
});

describe("cloneIssuerOf: certificate authority", () => {
  const cloneCa = (ca: { offered: readonly { id: string }[]; roles: MyRolesSource }) =>
    cloneIssuerOf(draft, { ca, policy: loaded(rolesOn("policy-old")) });

  it("keeps a CA outside the loaded list when the caller holds a role on it", () => {
    const result = cloneCa(loaded(rolesOn("ca-old")));
    expect([result?.caId, result?.template]).toEqual(["ca-old", "WebServer"]);
  });

  it("clears a CA and its template when the caller holds no role on it", () => {
    const result = cloneCa(loaded(rolesOn("x-1")));
    expect([result?.caId, result?.template]).toEqual(["", ""]);
  });

  it("keeps a CA inside the loaded list", () => {
    expect(cloneCa({ offered: [...firstPage("x"), { id: "ca-old" }], roles: loading })?.caId).toBe(
      "ca-old"
    );
  });

  it("waits while the caller's roles load instead of clearing or keeping", () => {
    expect(cloneCa(loaded(loading))).toBeUndefined();
  });

  it("keeps the CA when the caller's roles failed to load", () => {
    expect(cloneCa(loaded(failed))?.caId).toBe("ca-old");
  });
});

describe("cloneIssuerOf: self-signed", () => {
  it("has no CA to check, so it does not wait on CA roles", () => {
    expect(
      cloneIssuerOf(
        { ...draft, issuerType: IssuerType.SELF_SIGNED, caId: "", template: "" },
        { ca: loaded(loading), policy: loaded(rolesOn("policy-old")) }
      )?.policyId
    ).toBe("policy-old");
  });
});
