import { Meta } from "@infisical/cipher/ui/text";
import { TooltipText } from "@infisical/cipher/ui/tooltip";

import type { TAgentVaultSession } from "@app/hooks/api/agentVault/types";

import { APP_SESSION_ACCESS, appSessionAccessHint, appSessionIdleHint } from "./sessions";

// The NoExpiry dash, with the reason an app session has no date: its sign-in slides with use.
export const AppSessionExpiry = ({ app }: { app: NonNullable<TAgentVaultSession["client"]> }) => (
  <TooltipText asChild content={appSessionIdleHint(app)}>
    <Meta mono={false} role="img" aria-label="Doesn't expire while in use">
      {"\u2014"}
    </Meta>
  </TooltipText>
);

export const AppSessionAccess = ({ session }: { session: TAgentVaultSession }) => (
  <TooltipText content={appSessionAccessHint(session)}>{APP_SESSION_ACCESS}</TooltipText>
);
