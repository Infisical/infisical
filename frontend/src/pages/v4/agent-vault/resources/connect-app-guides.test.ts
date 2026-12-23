import { describe, expect, test } from "vitest";

import {
  CONNECT_APP_GUIDES,
  isOtherGuidesApp,
  mcpServerNameOf,
  OTHER_APP
} from "./connect-app-guides";

const guideOf = (key: string) => {
  const guide = CONNECT_APP_GUIDES.find((entry) => entry.key === key);
  if (!guide) throw new Error(`No guide for ${key}`);
  return guide;
};

describe("isOtherGuidesApp", () => {
  test("a listed app that signs in never passes for the one being connected", () => {
    expect(isOtherGuidesApp(guideOf("codex"), { key: "claude-code" })).toBe(true);
    expect(isOtherGuidesApp(guideOf("codex"), { key: "codex" })).toBe(false);
  });

  test("an app Infisical doesn't recognize may be the one being connected", () => {
    expect(isOtherGuidesApp(guideOf("vscode"), { key: null })).toBe(false);
    expect(isOtherGuidesApp(guideOf("vscode"), { key: "not-listed" })).toBe(false);
  });

  test("another app covers every app, listed ones included", () => {
    expect(isOtherGuidesApp(guideOf(OTHER_APP), { key: "claude-code" })).toBe(false);
  });
});

describe("mcpServerNameOf", () => {
  test("two projects get different names, so an app can hold both", () => {
    expect(mcpServerNameOf("sales-x1y2")).toBe("agent-vault-sales-x1y2");
    expect(mcpServerNameOf("design-a3b4")).toBe("agent-vault-design-a3b4");
  });

  test("a project already called Agent Vault doesn't repeat it", () => {
    expect(mcpServerNameOf("agent-vault-x1y2")).toBe("agent-vault-x1y2");
  });
});
