import { useState } from "react";
import { BadgeCheckIcon } from "lucide-react";

import { Tooltip, TooltipContent, TooltipTrigger } from "@app/components/v3";
import { ProviderIcon } from "@app/components/v3/platform/ProviderIcon";
import { cn } from "@app/components/v3/utils";
import { TAgentVaultMcpApp } from "@app/hooks/api/agentVault/types";

// The server sets iconKey only for a client ID it recognizes, so a self-chosen name never gets a vendor's icon.
const APP_ICONS: Record<string, string> = {
  claude: "Anthropic.png",
  "claude-code": "Anthropic.png",
  chatgpt: "OpenAI.png",
  codex: "OpenAI.png"
};

type TApp = Pick<TAgentVaultMcpApp, "name"> & { iconKey?: string | null };

export const McpAppIcon = ({ app, className }: { app: TApp; className?: string }) => {
  const [hasImageError, setHasImageError] = useState(false);
  const image = app.iconKey ? APP_ICONS[app.iconKey] : undefined;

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
          className="size-full object-contain p-1"
          onError={() => setHasImageError(true)}
        />
      ) : (
        app.name.trim().charAt(0).toUpperCase()
      )}
    </span>
  );
};

export const VerifiedAppMark = ({ className }: { className?: string }) => (
  <Tooltip>
    <TooltipTrigger asChild>
      <BadgeCheckIcon
        role="img"
        aria-label="Verified app"
        className={cn("size-3.5 shrink-0 text-success", className)}
      />
    </TooltipTrigger>
    <TooltipContent>Infisical recognizes this app by its client ID.</TooltipContent>
  </Tooltip>
);

/**
 * "Claude · claude.ai". The name is what the app calls itself, so the host of its client ID always goes with it. Only
 * an OAuth application registered in the organization, whose name an admin set, has no host.
 */
export const mcpAppLabel = (app: Pick<TAgentVaultMcpApp, "name" | "host">) =>
  app.host ? `${app.name} · ${app.host}` : app.name;

export const McpAppName = ({
  app,
  className
}: {
  app: Pick<TAgentVaultMcpApp, "name" | "host" | "verified">;
  className?: string;
}) => (
  <span className={cn("flex min-w-0 items-center gap-1.5", className)}>
    <span className="truncate" title={mcpAppLabel(app)}>
      {app.name}
      {app.host && <span className="text-muted"> · {app.host}</span>}
    </span>
    {app.verified && <VerifiedAppMark />}
  </span>
);
