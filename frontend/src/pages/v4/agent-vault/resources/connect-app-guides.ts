// These steps follow the guides in docs/documentation/platform/agent-vault/guides/. Update them together.
import type { TAgentVaultMcpApp } from "@app/hooks/api/agentVault/types";

import { AgentVaultDocs } from "./agent-vault-utils";

export type TConnectAppStep = {
  title: string;
  detail?: string;
  /** Opens the app's own page for the step in a new tab. */
  link?: { label: string; href: string };
  copies?: { label: string; value: string; isCommand?: boolean }[];
};

export type TConnectAppGuide = {
  /** The key the server gives the app once it recognizes its client ID, or "other". */
  key: string;
  name: string;
  hint: string;
  docsUrl: string;
  steps: (server: { name: string; url: string }) => TConnectAppStep[];
  note?: string;
};

export const OTHER_APP = "other";

const SERVER_NAME = "agent-vault";

/** One name per project, since an app refuses a second MCP server with a name it already has. */
export const mcpServerNameOf = (projectSlug?: string) => {
  if (!projectSlug) return SERVER_NAME;
  return projectSlug.startsWith(SERVER_NAME) ? projectSlug : `${SERVER_NAME}-${projectSlug}`;
};

export const CONNECT_APP_GUIDES: TConnectAppGuide[] = [
  {
    key: "claude",
    name: "Claude",
    hint: "Web and desktop",
    docsUrl: AgentVaultDocs.claude,
    steps: ({ name, url }) => [
      {
        title: "Add a custom connector",
        detail: "In Claude, go to Customize > Connectors, select +, then Add custom connector."
      },
      {
        title: "Enter this name and MCP URL",
        copies: [
          { label: "Name", value: name },
          { label: "MCP URL", value: url }
        ]
      },
      { title: "Select Continue on each screen, then Add and Connect" },
      { title: "Sign in to Infisical and select Allow Claude" }
    ],
    note: "On a Team or Enterprise plan, an owner adds the connector first in Organization settings > Connectors."
  },
  {
    key: "claude-code",
    name: "Claude Code",
    hint: "Terminal",
    docsUrl: AgentVaultDocs.claudeCode,
    steps: ({ name, url }) => [
      {
        title: "Run this in your terminal",
        copies: [
          {
            label: "command",
            value: `claude mcp add --transport http --scope user ${name} ${url}`,
            isCommand: true
          }
        ]
      },
      {
        title: "Sign in to Infisical and select Allow Claude Code",
        detail: `To open the sign-in, start Claude Code, run /mcp and select ${name}.`
      }
    ]
  },
  {
    key: "chatgpt",
    name: "ChatGPT",
    hint: "Web and desktop",
    docsUrl: AgentVaultDocs.chatgpt,
    steps: ({ name, url }) => [
      {
        title: "Add a custom MCP server",
        detail: "On the Plugins page, select Add, then Add custom MCP server.",
        link: { label: "Open Plugins", href: "https://chatgpt.com/plugins" }
      },
      {
        title: "Enter this name and server URL",
        detail: "Select OAuth as the authentication.",
        copies: [
          { label: "Name", value: name },
          { label: "Server URL", value: url }
        ]
      },
      { title: "Select I understand and want to continue, Create as a plugin, then Continue" },
      { title: "Sign in to Infisical and select Allow ChatGPT" }
    ],
    note: "On a Business, Enterprise or Edu plan, only admins and owners can add it."
  },
  {
    key: "codex",
    name: "Codex",
    hint: "Terminal",
    docsUrl: AgentVaultDocs.codex,
    steps: ({ name, url }) => [
      {
        title: "Run this in your terminal",
        copies: [{ label: "command", value: `codex mcp add ${name} --url ${url}`, isCommand: true }]
      },
      {
        title: "Sign in to Infisical and select Allow Codex",
        detail: "This opens the sign-in in your browser.",
        copies: [{ label: "sign-in command", value: `codex mcp login ${name}`, isCommand: true }]
      }
    ]
  },
  {
    key: "vscode",
    name: "VS Code",
    hint: "Editor",
    docsUrl: AgentVaultDocs.vsCode,
    steps: ({ name, url }) => [
      {
        title: "Add an MCP server",
        detail: "In VS Code, open the Command Palette, run MCP: Add Server, then select HTTP."
      },
      {
        title: "Enter this MCP URL and name",
        copies: [
          { label: "MCP URL", value: url },
          { label: "Name", value: name }
        ]
      },
      {
        title: "Sign in to Infisical and select Allow VS Code",
        detail: "VS Code opens the sign-in when it first connects."
      }
    ]
  },
  {
    key: OTHER_APP,
    name: "Another app",
    hint: "By MCP URL",
    docsUrl: AgentVaultDocs.mcpGateways,
    steps: ({ url }) => [
      {
        title: "Add this URL as a remote MCP server",
        detail: "The app has to support HTTP MCP servers that sign in with OAuth.",
        copies: [{ label: "MCP URL", value: url }]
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
