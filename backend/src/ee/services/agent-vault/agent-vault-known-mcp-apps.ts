import RE2 from "re2";

// The MCP apps we recognize, in the order admins see them.
export enum AgentVaultKnownMcpApp {
  Claude = "claude",
  ClaudeCode = "claude-code",
  ChatGpt = "chatgpt",
  Codex = "codex",
  VsCode = "vscode"
}

// The MCP apps whose client ID (an OAuth Client ID Metadata Document URL on the vendor's own domain) we recognize. The
// key picks the app's icon and decides which of a project's allowed-apps switches applies to it, so every pattern
// matches the full URL. Every app is still shown as its self-reported name plus the client ID's host, so an unknown app
// can't pass as one of these by choosing its name. Widening a key's pattern once projects have saved allowed apps moves
// the clients it newly matches from "Other apps" to that key's switch. ChatGPT and Codex vary a path segment per
// connector or server, so they match by pattern; Codex comes first since its URLs also fit ChatGPT's pattern.
const KNOWN_MCP_APPS: { key: AgentVaultKnownMcpApp; name: string; pattern: RE2 }[] = [
  {
    key: AgentVaultKnownMcpApp.Claude,
    name: "Claude",
    pattern: new RE2("^https://claude\\.ai/oauth/mcp-oauth-client-metadata$")
  },
  {
    key: AgentVaultKnownMcpApp.ClaudeCode,
    name: "Claude Code",
    pattern: new RE2("^https://claude\\.ai/oauth/claude-code-client-metadata$")
  },
  {
    key: AgentVaultKnownMcpApp.Codex,
    name: "Codex",
    pattern: new RE2("^https://chatgpt\\.com/oauth/codex/(?:[A-Za-z0-9_-]+/)?client\\.json$")
  },
  {
    key: AgentVaultKnownMcpApp.ChatGpt,
    name: "ChatGPT",
    pattern: new RE2("^https://chatgpt\\.com/oauth/(?:[A-Za-z0-9_-]+/)?client\\.json$")
  },
  {
    key: AgentVaultKnownMcpApp.VsCode,
    name: "VS Code",
    pattern: new RE2("^https://(?:insiders\\.)?vscode\\.dev/oauth/client-metadata\\.json$")
  }
];

export const KNOWN_MCP_APP_NAMES = Object.fromEntries(KNOWN_MCP_APPS.map(({ key, name }) => [key, name])) as Record<
  AgentVaultKnownMcpApp,
  string
>;

export type TAgentVaultMcpApp = {
  id: string;
  // What the app calls itself, snapshotted at sign-in. Always shown with `host`.
  name: string;
  // The client ID's host. Null for an OAuth application registered in the organization, whose name an admin set.
  host: string | null;
  // The recognised app ("claude", "chatgpt"), or null when the client ID matches none of them.
  key: string | null;
};

export const findKnownMcpApp = (clientId: string) =>
  KNOWN_MCP_APPS.find(({ pattern }) => pattern.test(clientId)) ?? null;

const hostOf = (clientId: string) => {
  try {
    const url = new URL(clientId);
    return url.protocol === "https:" ? url.hostname : null;
  } catch {
    return null;
  }
};

export const toMcpAppView = ({ clientId, clientName }: { clientId: string; clientName: string }): TAgentVaultMcpApp => {
  const known = findKnownMcpApp(clientId);
  return {
    id: clientId,
    name: clientName,
    host: hostOf(clientId),
    key: known?.key ?? null
  };
};
