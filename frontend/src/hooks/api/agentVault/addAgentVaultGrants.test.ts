import { beforeEach, describe, expect, it, vi } from "vitest";

import { AgentVaultGrantTargetType } from "./enums";
import { addAgentVaultGrants } from "./mutations";

const post = vi.hoisted(() => vi.fn());
vi.mock("@app/config/request", () => ({ apiRequest: { post } }));
vi.mock("@app/context", () => ({ useOrganization: vi.fn() }));

const service = { type: AgentVaultGrantTargetType.Service, id: "target" };
const ids = { machineIdentityIds: ["agent"] };
const grant = { id: "agent", type: "machineIdentity", grantedAt: "2026-04-01T12:00:00Z" };
const temporary = { ...grant, expiresAt: "2026-04-01T13:30:00Z" };

describe("addAgentVaultGrants", () => {
  beforeEach(() => {
    post.mockReset();
  });

  it.each([
    [AgentVaultGrantTargetType.Service, "services"],
    [AgentVaultGrantTargetType.AccessBundle, "access-bundles"],
    [AgentVaultGrantTargetType.Skill, "skills"]
  ] as const)("keeps permanent %s grants on the original endpoint", async (type, path) => {
    const data = { members: [grant], skipped: [] };
    post.mockResolvedValue({ data });
    await expect(addAgentVaultGrants({ target: { type, id: "target" }, ...ids })).resolves.toEqual(
      data
    );
    expect(post).toHaveBeenCalledExactlyOnceWith(`/api/v1/agent-vault/${path}/target/members`, ids);
  });

  it.each([
    [AgentVaultGrantTargetType.Service, "services"],
    [AgentVaultGrantTargetType.AccessBundle, "access-bundles"]
  ] as const)(
    "uses the temporary %s endpoint and leaves skipped members alone",
    async (type, path) => {
      const data = { members: [temporary], skipped: [{ id: "existing", type: "machineIdentity" }] };
      const params = { machineIdentityIds: ["agent", "existing"], expiry: "90m" };
      post.mockResolvedValue({ data });
      await expect(
        addAgentVaultGrants({ target: { type, id: "target" }, ...params })
      ).resolves.toEqual(data);
      expect(post).toHaveBeenCalledExactlyOnceWith(
        `/api/v1/agent-vault/${path}/target/members/temporary`,
        params
      );
    }
  );

  it("does not fall back to permanent grants when the temporary endpoint is unavailable", async () => {
    post.mockRejectedValue(new Error("Not found"));
    const params = { ...ids, expiry: "90m" };
    await expect(addAgentVaultGrants({ target: service, ...params })).rejects.toThrow("Not found");
    expect(post).toHaveBeenCalledExactlyOnceWith(
      "/api/v1/agent-vault/services/target/members/temporary",
      params
    );
  });

  it.each([undefined, null, "invalid", grant.grantedAt])(
    "checks every new deadline and rejects %s",
    async (expiresAt) => {
      post.mockResolvedValue({
        data: { members: [temporary, { ...grant, id: "other", expiresAt }], skipped: [] }
      });
      await expect(
        addAgentVaultGrants({
          target: service,
          machineIdentityIds: ["agent", "other"],
          expiry: "90m"
        })
      ).rejects.toThrow("Check the granted access");
      expect(post).toHaveBeenCalledTimes(1);
    }
  );

  it("refuses to submit a temporary direct skill grant", async () => {
    const target = { type: AgentVaultGrantTargetType.Skill, id: "target" };
    await expect(addAgentVaultGrants({ target, ...ids, expiry: "90m" })).rejects.toThrow(
      "skill grants"
    );
    expect(post).not.toHaveBeenCalled();
  });
});
