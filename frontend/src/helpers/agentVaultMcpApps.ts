import type { TAgentVaultMcpApp } from "@app/hooks/api/agentVault/types";

// The server sets key only for a client ID it recognizes, so a self-chosen name never gets a vendor's icon.
export const MCP_APP_MAP: Record<string, { name: string; image: string }> = {
  claude: { name: "Claude", image: "Claude.svg" },
  "claude-code": { name: "Claude Code", image: "Claude.svg" },
  chatgpt: { name: "ChatGPT", image: "OpenAI.png" },
  codex: { name: "Codex", image: "OpenAI.png" },
  vscode: { name: "VS Code", image: "VSCode.svg" }
};

/**
 * An app Infisical recognizes by its client ID goes by its name. Any other app names itself, so the host of its client
 * ID goes with it: "My Agent (evil.example)". Only an OAuth application registered in the organization, whose name an
 * admin set, has no host.
 */
export const mcpAppLabel = (app: Pick<TAgentVaultMcpApp, "name" | "host" | "key">) =>
  app.key === null && app.host ? `${app.name} (${app.host})` : app.name;

/** A self-named app shows its client ID's host and a Self-reported badge beside its name. */
export const isSelfReportedMcpApp = (app: Pick<TAgentVaultMcpApp, "host" | "key">) =>
  app.key === null && Boolean(app.host);
