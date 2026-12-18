import { useState } from "react";

import { Badge } from "@app/components/v3";
import { ProviderIcon } from "@app/components/v3/platform/ProviderIcon";
import { cn } from "@app/components/v3/utils";
import { mcpAppLabel, MCP_APP_MAP } from "@app/helpers/agentVaultMcpApps";
import { TAgentVaultMcpApp } from "@app/hooks/api/agentVault/types";

type TApp = Pick<TAgentVaultMcpApp, "name" | "key">;

export const McpAppIcon = ({ app, className }: { app: TApp; className?: string }) => {
  const [hasImageError, setHasImageError] = useState(false);
  // An app Infisical doesn't recognize gets the generic MCP icon, so a self-chosen name never gets a vendor's logo.
  const image = (app.key ? MCP_APP_MAP[app.key]?.image : undefined) ?? "MCP.png";

  return (
    <span
      aria-hidden
      className={cn(
        "flex size-6 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-border text-xs text-foreground/70",
        className
      )}
    >
      {!hasImageError ? (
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
