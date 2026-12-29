// @vitest-environment jsdom
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentVaultGrantTargetType } from "@app/hooks/api/agentVault/enums";

import { agentVaultDemoStore, seedDemoProject } from "../../data/agent-vault-demo-store";
import { ManageAccessPanel } from "./manage-access-sheet";

vi.mock("../../data/adapters", async () => {
  const { agentVaultResourcesDemo } = await import("../../data/agent-vault-resources/demo");
  return { useV4Adapter: () => agentVaultResourcesDemo };
});
vi.mock("../../access/toast", () => ({ failed: vi.fn(), saved: vi.fn(), toast: vi.fn() }));
vi.mock("../../access/product/agent-vault/shared", () => ({ PendingInvitationBadge: () => null }));
vi.mock("./shared", () => ({ DateCell: ({ value }: { value: string }) => <span>{value}</span> }));

let host: HTMLDivElement;
let root: Root;
const projectId = "grants";
const target = { id: "target", name: "Release" };
const button = () =>
  host.querySelector<HTMLButtonElement>('[aria-label="Grant access to ci-release-agent"]');

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    }
  );
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const now = new Date().toISOString();
  seedDemoProject(projectId, {
    bundles: [
      {
        ...target,
        serviceIds: [],
        skillIds: [],
        description: null,
        members: [],
        createdAt: now,
        updatedAt: now
      }
    ]
  });
});
afterEach(() => {
  React.act(() => root.unmount());
  host.remove();
  agentVaultDemoStore.update(() => ({ projects: {}, counter: 100 }));
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const choose = async (label: string) => {
  await React.act(async () => {
    button()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((el) =>
    el.textContent?.includes(label)
  );
  expect(item).toBeDefined();
  await React.act(async () => item?.click());
};

describe("Manage access", () => {
  it.each([AgentVaultGrantTargetType.Service, AgentVaultGrantTargetType.AccessBundle])(
    "reoffers the %s when its grant expires and allows a permanent regrant",
    async (type) => {
      await React.act(async () =>
        root.render(<ManageAccessPanel projectId={projectId} target={{ ...target, type }} />)
      );
      expect(button()).toBeTruthy();
      await choose("1 hour");
      expect(host.textContent).toContain("Expires");
      await React.act(async () => {
        vi.advanceTimersByTime(3_599_999);
      });
      expect(button()).toBeNull();
      await React.act(async () => {
        vi.advanceTimersByTime(1);
      });
      expect(button()).toBeTruthy();
      await choose("Never");
      await React.act(async () => {
        vi.advanceTimersByTime(900_000);
      });
      expect(button()).toBeNull();
      expect(host.textContent).not.toContain("Expires");
    }
  );

  it.each([AgentVaultGrantTargetType.Service, AgentVaultGrantTargetType.AccessBundle])(
    "requires a valid duration and confirms a custom %s grant before it takes effect",
    async (type) => {
      await React.act(async () =>
        root.render(<ManageAccessPanel projectId={projectId} target={{ ...target, type }} />)
      );
      await choose("Custom");
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
      const amount = dialog.querySelector<HTMLInputElement>('input[aria-label="Custom expiry"]')!;
      const confirm = Array.from(dialog.querySelectorAll("button")).find((item) =>
        item.textContent?.startsWith("Grant access")
      )!;
      const enterHours = (value: string) =>
        React.act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
            amount,
            value
          );
          amount.dispatchEvent(new Event("input", { bubbles: true }));
        });

      await enterHours("0");
      expect(dialog.textContent).toContain("At least 1 minute");
      await React.act(async () => confirm.click());
      expect(button()).toBeTruthy();
      // Thirty days exceeds the maximum delay of a single browser timeout.
      await enterHours("720");
      const cancel = Array.from(dialog.querySelectorAll("button")).find(
        (item) => item.textContent?.trim() === "Cancel"
      )!;
      await React.act(async () => cancel.click());
      const discardDialog = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
      expect(discardDialog.textContent).toContain("The temporary access you set will be lost.");
      const discard = Array.from(discardDialog.querySelectorAll("button")).find(
        (item) => item.textContent?.trim() === "Discard"
      )!;
      await React.act(async () => discard.click());
      expect(button()).toBeTruthy();
      await choose("Custom");
      const newDialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
      const newAmount = newDialog.querySelector<HTMLInputElement>(
        'input[aria-label="Custom expiry"]'
      )!;
      const newConfirm = Array.from(newDialog.querySelectorAll("button")).find((item) =>
        item.textContent?.startsWith("Grant access")
      )!;
      expect(newAmount.value).toBe("");
      await React.act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          newAmount,
          "720"
        );
        newAmount.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await React.act(async () => newConfirm.click());
      expect(button()).toBeNull();
      expect(host.textContent).toContain("Expires");
      await React.act(async () => {
        vi.advanceTimersByTime(720 * 3_600_000 - 1);
      });
      expect(button()).toBeNull();
      await React.act(async () => {
        vi.advanceTimersByTime(1);
      });
      expect(button()).toBeTruthy();
    }
  );

  it("keeps direct skill grants one click", async () => {
    await React.act(async () =>
      root.render(
        <ManageAccessPanel
          projectId={projectId}
          target={{ ...target, type: AgentVaultGrantTargetType.Skill }}
        />
      )
    );
    expect(button()).toBeTruthy();
    await React.act(async () => button()?.click());
    expect(button()).toBeNull();
    expect(host.textContent).not.toContain("Expires");
  });
});
