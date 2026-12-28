import { describe, expect, test } from "vitest";

import {
  appNoLongerAllowedMessage,
  appNotAllowedMessage,
  applyPatch,
  changedSwitches,
  createConfig,
  isAppAllowed,
  resolveAllowedApps,
  toAllowedAppsConfig
} from "./agent-vault-allowed-apps-fns";

const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const CHATGPT = "https://chatgpt.com/oauth/abc/client.json";
const CODEX = "https://chatgpt.com/oauth/codex/client.json";
const VSCODE = "https://vscode.dev/oauth/client-metadata.json";
const UNKNOWN = "https://mybot.dev/client.json";
const ORG_APP = "6f9619ff-8b86-4d01-b42d-00cf4fc964ff";

const ALL_KNOWN = { claude: true, "claude-code": true, chatgpt: true, codex: true, vscode: true };

describe("no saved config", () => {
  test.each([CLAUDE, CHATGPT, UNKNOWN, ORG_APP])("allows %s", (clientId) => {
    expect(isAppAllowed(null, clientId)).toBe(true);
  });

  test("lists every recognized app as allowed, and other apps too", () => {
    expect(resolveAllowedApps(null)).toEqual({
      apps: [
        { key: "claude", name: "Claude", allowed: true },
        { key: "claude-code", name: "Claude Code", allowed: true },
        { key: "chatgpt", name: "ChatGPT", allowed: true },
        { key: "codex", name: "Codex", allowed: true },
        { key: "vscode", name: "VS Code", allowed: true }
      ],
      allowOtherApps: true
    });
  });
});

describe("the first save", () => {
  test("stores every recognized app, on unless the request turns it off", () => {
    expect(createConfig({ apps: { chatgpt: false } })).toEqual({
      apps: { ...ALL_KNOWN, chatgpt: false },
      allowOtherApps: true
    });
  });

  test("turning off other apps leaves every recognized app on", () => {
    const config = createConfig({ allowOtherApps: false });
    expect(config.apps).toEqual(ALL_KNOWN);
    expect(isAppAllowed(config, CLAUDE)).toBe(true);
    expect(isAppAllowed(config, UNKNOWN)).toBe(false);
    expect(isAppAllowed(config, ORG_APP)).toBe(false);
  });
});

describe("later saves", () => {
  test("write only the keys they send", () => {
    const config = createConfig({});
    expect(applyPatch(config, { apps: { codex: false } })).toEqual({
      apps: { ...ALL_KNOWN, codex: false },
      allowOtherApps: true
    });
  });

  test("Codex off leaves ChatGPT on", () => {
    const config = applyPatch(createConfig({}), { apps: { codex: false } });
    expect(isAppAllowed(config, CODEX)).toBe(false);
    expect(isAppAllowed(config, CHATGPT)).toBe(true);
  });
});

describe("changed switches", () => {
  test("name only what the save flipped", () => {
    const config = applyPatch(createConfig({}), { apps: { codex: false } });
    expect(changedSwitches(config, { apps: { claude: true, codex: true }, allowOtherApps: true })).toEqual({
      apps: { codex: true }
    });
  });

  test("are empty when a save re-sends current values", () => {
    expect(changedSwitches(null, { apps: { chatgpt: true }, allowOtherApps: true })).toEqual({});
  });

  test("include Other apps when it flips", () => {
    expect(changedSwitches(null, { allowOtherApps: false })).toEqual({ allowOtherApps: false });
  });
});

describe("an app recognized in a later release", () => {
  // A row saved before VS Code was recognized has no key for it.
  const withoutVscode = Object.fromEntries(Object.entries(ALL_KNOWN).filter(([key]) => key !== "vscode"));
  const saved = toAllowedAppsConfig({ apps: withoutVscode, allowOtherApps: true })!;

  test("follows other apps while the row has no key for it", () => {
    expect(isAppAllowed(saved, VSCODE)).toBe(true);
    const otherAppsOff = applyPatch(saved, { allowOtherApps: false });
    expect(isAppAllowed(otherAppsOff, VSCODE)).toBe(false);
    expect(resolveAllowedApps(otherAppsOff).apps).toContainEqual({ key: "vscode", name: "VS Code", allowed: false });
  });

  test("turning off another app doesn't add a key for it", () => {
    const patched = applyPatch(saved, { apps: { claude: false } });
    expect(patched.apps).not.toHaveProperty("vscode");
    expect(isAppAllowed(patched, VSCODE)).toBe(true);
  });

  test("gets its own switch once an admin sets it", () => {
    const patched = applyPatch(applyPatch(saved, { apps: { vscode: true } }), { allowOtherApps: false });
    expect(isAppAllowed(patched, VSCODE)).toBe(true);
  });
});

describe("a stored row", () => {
  test("drops entries that aren't booleans instead of throwing", () => {
    const config = toAllowedAppsConfig({ apps: { claude: "no", chatgpt: false, codex: null }, allowOtherApps: false })!;
    expect(config.apps).toEqual({ chatgpt: false });
    expect(isAppAllowed(config, CLAUDE)).toBe(false);
  });

  test.each([null, "oops", [true], 3])("reads %j as no saved switches", (apps) => {
    const config = toAllowedAppsConfig({ apps, allowOtherApps: true })!;
    expect(config.apps).toEqual({});
    expect(isAppAllowed(config, CLAUDE)).toBe(true);
  });

  test("ignores keys it doesn't recognize, and keeps them through a save", () => {
    const config = toAllowedAppsConfig({ apps: { ...ALL_KNOWN, copilot: false }, allowOtherApps: true })!;
    expect(resolveAllowedApps(config).apps.map((app) => app.key)).not.toContain("copilot");
    expect(applyPatch(config, { apps: { claude: false } }).apps).toHaveProperty("copilot", false);
  });
});

describe("messages", () => {
  test("name a recognized app by its own name", () => {
    expect(
      appNotAllowedMessage({ projectName: "Acme", clientId: CODEX, clientName: "ChatGPT", host: "chatgpt.com" })
    ).toBe("Project Acme doesn't allow Codex. Ask a project admin if you need it.");
    expect(appNoLongerAllowedMessage(CODEX)).toBe("Codex isn't allowed in this project anymore.");
  });

  test("name another app by what it calls itself and its host", () => {
    expect(
      appNotAllowedMessage({ projectName: "Acme", clientId: UNKNOWN, clientName: "MyBot", host: "mybot.dev" })
    ).toBe(
      "Project Acme doesn't allow apps Infisical doesn't recognize, such as MyBot (mybot.dev). Ask a project admin if you need it."
    );
    expect(appNotAllowedMessage({ projectName: "Acme", clientId: ORG_APP, clientName: "Internal", host: null })).toBe(
      "Project Acme doesn't allow apps Infisical doesn't recognize, such as Internal. Ask a project admin if you need it."
    );
    expect(appNoLongerAllowedMessage(UNKNOWN)).toBe("This app isn't allowed in this project anymore.");
  });
});
