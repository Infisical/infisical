import RE2 from "re2";

// The MCP apps whose client ID (an OAuth Client ID Metadata Document URL on the vendor's own domain) we recognise. A
// match only adds an icon and a verified mark: every app is still shown as its self-reported name plus the client ID's
// host, so an unknown app can't pass as one of these by choosing its name. ChatGPT and Codex vary a path segment per
// connector or server, so they match by pattern; Codex comes first since its URLs also fit ChatGPT's pattern.
const KNOWN_MCP_APPS: { iconKey: string; pattern: RE2 }[] = [
  { iconKey: "claude", pattern: new RE2("^https://claude\\.ai/oauth/mcp-oauth-client-metadata$") },
  { iconKey: "claude-code", pattern: new RE2("^https://claude\\.ai/oauth/claude-code-client-metadata$") },
  { iconKey: "codex", pattern: new RE2("^https://chatgpt\\.com/oauth/codex/(?:[A-Za-z0-9_-]+/)?client\\.json$") },
  { iconKey: "chatgpt", pattern: new RE2("^https://chatgpt\\.com/oauth/(?:[A-Za-z0-9_-]+/)?client\\.json$") },
  { iconKey: "vscode", pattern: new RE2("^https://vscode\\.dev/oauth/client-metadata\\.json$") }
];

export type TAgentVaultMcpApp = {
  id: string;
  // What the app calls itself, snapshotted at sign-in. Always shown with `host`.
  name: string;
  // The client ID's host. Null for an OAuth application registered in the organization, whose name an admin set.
  host: string | null;
  verified: boolean;
  iconKey: string | null;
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
    verified: Boolean(known),
    iconKey: known?.iconKey ?? null
  };
};

// The shape audit events and hook payloads carry, without the UI-only icon.
export const toMcpAppAudit = (app: Pick<TAgentVaultMcpApp, "id" | "name" | "host" | "verified">) => ({
  id: app.id,
  name: app.name,
  host: app.host,
  verified: app.verified
});
