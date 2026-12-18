import { describe, expect, test } from "vitest";

import { resolveShellLocation, withoutNavItem, withoutNavItems } from "./location";
import { agentVaultSections } from "./navigation";

const base = "/projects/agent-vault/av-1";
const ADMIN_ROWS = [
  "sessions",
  "all-resources",
  "all-services",
  "all-skills",
  "all-access-bundles",
  "infrastructure",
  "global-variables",
  "hooks",
  "proxies",
  "mcp-gateways",
  "access",
  "audit",
  "settings"
];

const rowsOf = (sections: Parameters<typeof withoutNavItems>[0]) =>
  sections.map((section) => ({
    label: section.label,
    items: section.items.map((item) => item.id)
  }));

describe("Agent Vault sidebar", () => {
  test("a member keeps only My resources", () => {
    expect(rowsOf(withoutNavItems(agentVaultSections(base), ADMIN_ROWS))).toEqual([
      {
        label: "My resources",
        items: ["services", "skills", "access-bundles", "personal-variables", "my-connected-apps"]
      }
    ]);
  });

  test("an admin finds Proxies and MCP gateways under Infrastructure, right after All resources", () => {
    const administration = agentVaultSections(base).find(
      (section) => section.label === "Administration"
    );
    const ids = administration?.items.map((item) => item.id) ?? [];
    expect(ids.indexOf("infrastructure")).toBe(ids.indexOf("all-resources") + 1);
    expect(
      administration?.items
        .find((item) => item.id === "infrastructure")
        ?.children?.map((child) => child.id)
    ).toEqual(["proxies", "mcp-gateways"]);
  });

  test("an open Proxies or MCP gateways page highlights its row under Infrastructure", () => {
    expect(resolveShellLocation(`${base}/mcp-gateways`, undefined, false)).toMatchObject({
      current: { id: "mcp-gateways" },
      group: { id: "infrastructure" }
    });
  });

  test("All resources with one page left links to that page", () => {
    const administration = withoutNavItems(agentVaultSections(base), [
      "all-access-bundles",
      "all-skills"
    ]).find((section) => section.label === "Administration");
    expect(administration?.items.find((item) => item.id === "all-resources")).toMatchObject({
      path: `${base}/services`,
      search: { selectedTab: "all" },
      children: undefined
    });
  });

  test("the same path picks its row by selectedTab, and the caller's own row without one", () => {
    const at = (path: string, selectedTab?: string) =>
      resolveShellLocation(`${base}${path}`, selectedTab, false);
    expect(at("/services").current?.id).toBe("services");
    expect(at("/services", "all")).toMatchObject({
      current: { id: "all-services" },
      group: { id: "all-resources" }
    });
    expect(at("/access-bundles/bundle-1", "all").current?.id).toBe("all-access-bundles");
    expect(at("/access-bundles/bundle-1").current?.id).toBe("access-bundles");
    expect(at("/variables").current?.id).toBe("personal-variables");
    expect(at("/variables", "global").current?.id).toBe("global-variables");
    expect(at("/agent-connections").current?.id).toBe("my-connected-apps");
  });

  test("Connected apps for admins is a Settings tab", () => {
    expect(resolveShellLocation(`${base}/settings`, "tab-allowed-mcp-apps", false)).toMatchObject({
      current: { id: "connected-apps-settings" },
      group: { id: "settings" }
    });
  });

  const asMember = (path: string, selectedTab?: string) =>
    ADMIN_ROWS.reduce(
      (shown, itemId) => withoutNavItem(shown, itemId),
      resolveShellLocation(`${base}${path}`, selectedTab, false)
    );

  test("a member on an Administration view of their own page gets their own row", () => {
    expect(asMember("/services", "all")).toMatchObject({
      current: { id: "services" },
      group: undefined
    });
    expect(asMember("/access-bundles/bundle-1", "all").current?.id).toBe("access-bundles");
    expect(asMember("/variables", "global").current?.id).toBe("personal-variables");
  });

  test("a member on an admin-only page keeps it as current, so the trail still names it", () => {
    expect(asMember("/sessions").current?.id).toBe("sessions");
  });

  test("a member on a page in a hidden group keeps that page as current, not the first row", () => {
    expect(asMember("/settings", "tab-project-general")).toMatchObject({
      current: { id: "general" },
      group: undefined
    });
  });

  test("the row that's left in a collapsed group stays current", () => {
    const location = ["all-access-bundles", "all-services"].reduce(
      (shown, itemId) => withoutNavItem(shown, itemId),
      resolveShellLocation(`${base}/skills`, "all", false)
    );
    expect(location).toMatchObject({ current: { id: "all-resources" }, group: undefined });
  });
});

describe("Infrastructure Management stacks", () => {
  const project = "/projects/infra-management/project-1";

  test("a stack's pages get their own level, with the project's kept above it", () => {
    const at = resolveShellLocation(`${project}/stacks/stack-1/runs/run-1`, undefined, false);
    expect(at).toMatchObject({ level: "infra-stack", stackId: "stack-1", current: { id: "runs" } });
    expect(at.projectSections?.[0].items[0].id).toBe("stacks");
  });

  test("the stack list stays on the project's level", () => {
    expect(resolveShellLocation(`${project}/stacks`, undefined, false)).toMatchObject({
      level: "infra",
      current: { id: "stacks" }
    });
  });
});
