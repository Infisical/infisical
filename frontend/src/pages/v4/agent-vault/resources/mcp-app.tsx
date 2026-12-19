import { Badge } from "@infisical/cipher/ui/badge";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { NameLine } from "@infisical/cipher/ui/name-line";
import { Meta } from "@infisical/cipher/ui/text";

import { isSelfReportedMcpApp, mcpAppLabel } from "@app/helpers/agentVaultMcpApps";
import type { TAgentVaultMcpApp } from "@app/hooks/api/agentVault/types";

import { ProviderIcon } from "../../components/provider-icon";
import { providerMedia } from "../../components/provider-label";

type TApp = Pick<TAgentVaultMcpApp, "name" | "host" | "key">;

/** The app's logo when Infisical recognizes it, otherwise the generic MCP icon, so a self-chosen name never gets a vendor's icon. */
export const McpAppMedia = ({ app, size = "sm" }: { app: TApp; size?: "sm" | "md" | "xl" }) =>
  (app.key ? providerMedia("mcp-app", app.key, size) : undefined) ?? (
    <ProviderIcon icon="MCP.png" alt="" size={size} aria-hidden />
  );

export const SelfReportedBadge = ({ host }: { host?: string }) => (
  <Badge
    tone="warn"
    size="sm"
    className="shrink-0"
    reason={
      host
        ? `This app named itself. Infisical doesn't recognize it. It signs in from ${host}.`
        : "This app named itself. Infisical doesn't recognize it."
    }
  >
    Self-reported
  </Badge>
);

/** The host of a self-named app and its Self-reported badge, held whole so a long name never pushes them out of view. */
export const McpAppHost = ({ app }: { app: TApp }) =>
  isSelfReportedMcpApp(app) ? (
    <Inline gap={6} align="center" wrap={false} className="shrink-0">
      <Meta mono={false}>{app.host}</Meta>
      <SelfReportedBadge />
    </Inline>
  ) : null;

export const McpAppLine = ({ app, media = true }: { app: TApp; media?: boolean }) => (
  <Stack gap={2}>
    <NameLine
      title={mcpAppLabel(app)}
      media={media ? <McpAppMedia app={app} /> : undefined}
      badges={isSelfReportedMcpApp(app) ? <SelfReportedBadge /> : undefined}
    >
      {app.name}
    </NameLine>
    {/* On its own line so a long self-chosen name never hides what tells a lookalike apart. */}
    {isSelfReportedMcpApp(app) && <Meta mono={false}>{app.host}</Meta>}
  </Stack>
);
