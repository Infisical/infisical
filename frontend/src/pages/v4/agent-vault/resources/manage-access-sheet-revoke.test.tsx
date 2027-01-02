// @vitest-environment jsdom
import * as React from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { AgentVaultGrantTargetType } from "@app/hooks/api/agentVault/enums";

import { ManageAccessPanel } from "./manage-access-sheet";

const useAvailableGrantMembers = vi.hoisted(() =>
  vi.fn(() => ({ data: { members: [], totalCount: 0 } }))
);
vi.mock("../../data/adapters", () => ({
  useV4Adapter: () => ({
    useGrantMembers: () => ({
      data: {
        members: [
          { id: "holder", type: "user", username: "legacy-holder", grantedAt: "2026-01-01" }
        ],
        totalCount: 1
      }
    }),
    useAvailableGrantMembers,
    useAddGrants: () => ({}),
    useRevokeGrants: () => ({})
  })
}));
vi.mock("../../access/toast", () => ({ failed: vi.fn(), saved: vi.fn(), toast: vi.fn() }));
vi.mock("../../access/product/agent-vault/shared", () => ({ PendingInvitationBadge: () => null }));
vi.mock("./shared", () => ({ DateCell: () => null }));

it("shows legacy direct grants without offering new grants in revoke-only mode", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await React.act(async () => {
      root.render(
        <ManageAccessPanel
          projectId="project"
          target={{ id: "github", name: "GitHub", type: AgentVaultGrantTargetType.Service }}
          canAdd={false}
        />
      );
    });
    expect(host.textContent).toContain("legacy-holder");
    expect(host.textContent).toContain("More actions for legacy-holder");
    expect(host.textContent).not.toContain("Not granted");
    expect(useAvailableGrantMembers.mock.lastCall).toHaveLength(4);
    expect(useAvailableGrantMembers).toHaveBeenLastCalledWith(
      "project",
      expect.any(Object),
      expect.any(Object),
      false
    );
  } finally {
    React.act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
