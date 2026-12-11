import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SessionStorageKeys } from "@app/const";
import { MfaMethod } from "@app/hooks/api/auth/types";
import { organizationKeys } from "@app/hooks/api/organization/queries";

import {
  clearCreatedOrganizationListCache,
  prepareCreatedOrganizationMfaHandoff
} from "./organizationCreation";

vi.mock("@app/config/request", () => ({ apiRequest: {} }));
vi.mock("@app/hooks/api/reactQuery", () => ({ getAuthToken: vi.fn() }));

const organizationId = "new-organization";
const challengeToken = "test-mfa-challenge-token";
const listKey = organizationKeys.getUserOrganizationsWithSubOrgs;
const storage = new Map<string, string>();
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

describe("new organization selection", () => {
  beforeEach(() => {
    queryClient.clear();
    storage.clear();
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key)
    });
  });

  afterEach(() => {
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  it("replaces the stale empty-list handoff with a fresh organization lookup and MFA search", async () => {
    const organizations = [{ id: organizationId, subOrganizations: [] }];
    const fetchOrganizations = vi.fn(() => Promise.resolve(organizations));
    const options = { queryKey: listKey, queryFn: fetchOrganizations };
    queryClient.setQueryData(listKey, []);

    // Reproduce the original failure: the inactive query is invalidated, but ensureQueryData
    // still returns its cached empty array instead of fetching the newly created organization.
    await queryClient.invalidateQueries({ queryKey: organizationKeys.getUserOrganizations });
    expect(await queryClient.ensureQueryData(options)).toEqual([]);
    expect(fetchOrganizations).not.toHaveBeenCalled();

    const search = prepareCreatedOrganizationMfaHandoff(queryClient, organizationId, {
      token: challengeToken,
      mfaMethod: MfaMethod.TOTP
    });

    expect(search).toEqual({ org_id: organizationId, mfa_method: MfaMethod.TOTP });
    expect(storage.get(SessionStorageKeys.MFA_TEMP_TOKEN)).toBe(challengeToken);
    expect(queryClient.getQueryData(listKey)).toBeUndefined();
    expect(await queryClient.ensureQueryData(options)).toEqual(organizations);
    expect(fetchOrganizations).toHaveBeenCalledTimes(1);
  });

  it.each([MfaMethod.EMAIL, MfaMethod.TOTP, MfaMethod.WEBAUTHN])(
    "preserves the server-provided MFA method %s and leaves the continuation pending",
    (mfaMethod) => {
      storage.set(SessionStorageKeys.ORG_LOGIN_SUCCESS_REDIRECT_URL, "pending-continuation");
      const search = prepareCreatedOrganizationMfaHandoff(queryClient, organizationId, {
        token: challengeToken,
        mfaMethod
      });
      expect(search).toEqual({ org_id: organizationId, mfa_method: mfaMethod });
      expect(storage.get(SessionStorageKeys.MFA_TEMP_TOKEN)).toBe(challengeToken);
      expect(storage.get(SessionStorageKeys.ORG_LOGIN_SUCCESS_REDIRECT_URL)).toBe(
        "pending-continuation"
      );
    }
  );

  it("uses the existing email MFA default when the optional method is absent", () => {
    expect(
      prepareCreatedOrganizationMfaHandoff(queryClient, organizationId, { token: challengeToken })
    ).toEqual({
      org_id: organizationId,
      mfa_method: MfaMethod.EMAIL
    });
    expect(storage.get(SessionStorageKeys.MFA_TEMP_TOKEN)).toBe(challengeToken);
  });

  it("clears only the picker list when selection fails after creation", async () => {
    queryClient.setQueryData(listKey, []);
    queryClient.setQueryData(organizationKeys.getUserOrganizations, ["other-cache"]);
    queryClient.setQueryData(["unrelated"], "keep");
    clearCreatedOrganizationListCache(queryClient);
    expect(queryClient.getQueryData(listKey)).toBeUndefined();
    expect(queryClient.getQueryData(organizationKeys.getUserOrganizations)).toEqual([
      "other-cache"
    ]);
    expect(queryClient.getQueryData(["unrelated"])).toBe("keep");
    expect(storage.has(SessionStorageKeys.MFA_TEMP_TOKEN)).toBe(false);
    const organizations = [{ id: organizationId, subOrganizations: [] }];
    expect(
      await queryClient.ensureQueryData({
        queryKey: listKey,
        queryFn: () => Promise.resolve(organizations)
      })
    ).toEqual(organizations);
  });
});
