import type { TAgentVaultMcpApp } from "@app/hooks/api/agentVault/types";

export type TConnectAppStep = {
  title: string;
  detail?: string;
  /** Opens the app's own page for the step in a new tab. */
  link?: { label: string; href: string };
  copy?: { label: string; value: string; isCommand?: boolean };
};

export type TConnectAppGuide = {
  /** The key the server gives the app once it recognizes its client ID, or "other". */
  key: string;
  name: string;
  hint: string;
  steps: (mcpUrl: string) => TConnectAppStep[];
  note?: string;
};

export const OTHER_APP = "other";
const SERVER_NAME = "agent-vault";

const urlCopy = (value: string) => ({ label: "MCP URL", value });

export const CONNECT_APP_GUIDES: TConnectAppGuide[] = [
  {
    key: "claude",
    name: "Claude",
    hint: "Web and desktop",
    steps: (mcpUrl) => [
      {
        title: "Add a custom connector",
        detail: "In Claude, open Customize > Connectors, select +, then Add custom connector."
      },
      {
        title: `Name it ${SERVER_NAME} and paste this URL`,
        detail: "Keep the other options as they are, then select Add.",
        copy: urlCopy(mcpUrl)
      },
      { title: "Select Connect and sign in to Infisical" }
    ],
    note: "On a Team or Enterprise plan, an owner adds the connector first in Organization settings > Connectors."
  },
  {
    key: "claude-code",
    name: "Claude Code",
    hint: "Terminal",
    steps: (mcpUrl) => [
      {
        title: "Run this in your terminal",
        copy: {
          label: "command",
          value: `claude mcp add --transport http ${SERVER_NAME} ${mcpUrl}`,
          isCommand: true
        }
      },
      {
        title: "Sign in to Infisical",
        detail: `In Claude Code, run /mcp, select ${SERVER_NAME}, then sign in.`
      }
    ]
  },
  {
    key: "chatgpt",
    name: "ChatGPT",
    hint: "Web and desktop",
    steps: (mcpUrl) => [
      {
        title: "Add a custom MCP server",
        detail: "On the Plugins page, select Add, then Add custom MCP server.",
        link: { label: "Open Plugins", href: "https://chatgpt.com/plugins" }
      },
      {
        title: `Name it ${SERVER_NAME} and paste this as the Server URL`,
        detail: "Keep OAuth for authentication, then select Create as a plugin.",
        copy: urlCopy(mcpUrl)
      },
      { title: `Continue to ${SERVER_NAME}, sign in to Infisical and allow ChatGPT` }
    ],
    note: "On a Business, Enterprise or Edu plan, only admins and owners can add it."
  },
  {
    key: "codex",
    name: "Codex",
    hint: "Terminal",
    steps: (mcpUrl) => [
      {
        title: "Run this in your terminal",
        copy: {
          label: "command",
          value: `codex mcp add ${SERVER_NAME} --url ${mcpUrl}`,
          isCommand: true
        }
      },
      {
        title: "Sign in to Infisical",
        detail: "This opens your browser.",
        copy: {
          label: "sign-in command",
          value: `codex mcp login ${SERVER_NAME}`,
          isCommand: true
        }
      }
    ]
  },
  {
    key: "vscode",
    name: "VS Code",
    hint: "Editor",
    steps: (mcpUrl) => [
      {
        title: "Add an MCP server",
        detail: "In VS Code, open the Command Palette, run MCP: Add Server, then choose HTTP."
      },
      { title: `Paste this URL and name it ${SERVER_NAME}`, copy: urlCopy(mcpUrl) },
      { title: "Sign in to Infisical when VS Code asks" }
    ]
  },
  {
    key: OTHER_APP,
    name: "Another app",
    hint: "By MCP URL",
    steps: (mcpUrl) => [
      {
        title: "Add this URL as a remote MCP server",
        detail: "The app has to support HTTP MCP servers that sign in with OAuth.",
        copy: urlCopy(mcpUrl)
      },
      { title: "Sign in to Infisical when the app asks" }
    ]
  }
];

/**
 * Whether a sign-in came from another app on the list, so it can't be the one this guide is for. An app Infisical doesn't
 * recognize could be, and "Another app" covers them all.
 */
export const isOtherGuidesApp = (guide: TConnectAppGuide, app: Pick<TAgentVaultMcpApp, "key">) =>
  guide.key !== OTHER_APP &&
  app.key !== guide.key &&
  CONNECT_APP_GUIDES.some(({ key }) => key === app.key);
