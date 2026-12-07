import { useState } from "react";

import { Badge } from "@app/components/v3";
import { ProviderIcon } from "@app/components/v3/platform/ProviderIcon";
import { cn } from "@app/components/v3/utils";
import { TAgentVaultMcpApp } from "@app/hooks/api/agentVault/types";

// The server sets key only for a client ID it recognizes, so a self-chosen name never gets a vendor's icon.
const APP_ICONS: Record<string, string> = {
  claude: "Claude.svg",
  "claude-code": "Claude.svg",
  chatgpt: "OpenAI.png",
  codex: "OpenAI.png",
  vscode: "VSCode.svg"
};

type TApp = Pick<TAgentVaultMcpApp, "name" | "key">;

export const McpAppIcon = ({ app, className }: { app: TApp; className?: string }) => {
  const [hasImageError, setHasImageError] = useState(false);
  const image = app.key ? APP_ICONS[app.key] : undefined;

  return (
    <span
      aria-hidden
      className={cn(
        "flex size-6 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-border text-xs text-foreground/70",
        className
      )}
    >
      {image && !hasImageError ? (
        <ProviderIcon
          icon={image}
          alt=""
          className="size-full object-contain p-[12%]"
          onError={() => setHasImageError(true)}
        />
      ) : (
        app.name.trim().charAt(0).toUpperCase()
      )}
    </span>
  );
};

/**
 * An app Infisical recognizes by its client ID goes by its name. Any other app names itself, so the host of its client
 * ID goes with it: "My Agent (evil.example)". Only an OAuth application registered in the organization, whose name an
 * admin set, has no host.
 */
export const mcpAppLabel = (app: Pick<TAgentVaultMcpApp, "name" | "host" | "key">) =>
  app.key === null && app.host ? `${app.name} (${app.host})` : app.name;

export const McpAppName = ({
  app,
  className
}: {
  app: Pick<TAgentVaultMcpApp, "name" | "host" | "key">;
  className?: string;
}) => (
  <span className={cn("flex min-w-0 items-center gap-1.5", className)} title={mcpAppLabel(app)}>
    <span className="truncate">{app.name}</span>
    {/* The host is what tells a lookalike apart, so a long self-chosen name never pushes it out of view. */}
    {app.key === null && app.host && (
      <>
        <span className="flex-none text-muted">{app.host}</span>
        <Badge variant="warning" className="flex-none">
          Self-reported
        </Badge>
      </>
    )}
  </span>
);
