import { ReactNode } from "react";
import { CheckIcon, CircleAlertIcon, CircleDashedIcon } from "lucide-react";
import { twMerge } from "tailwind-merge";

import { Badge } from "@app/components/v3";
import { AgentVaultOauthStatus } from "@app/hooks/api/agentVault";

import { ExpandableValueList } from "./ExpandableValueList";
import { OAUTH_STATUS_LABELS } from "./serviceSchema";

const OAUTH_STATUS_VARIANTS = {
  [AgentVaultOauthStatus.Connected]: "success",
  [AgentVaultOauthStatus.NeedsReauthorization]: "danger",
  [AgentVaultOauthStatus.NeedsAdditionalScopes]: "warning",
  [AgentVaultOauthStatus.NotConnected]: "neutral"
} as const;

const OAUTH_STATUS_ICONS = {
  [AgentVaultOauthStatus.Connected]: CheckIcon,
  [AgentVaultOauthStatus.NeedsReauthorization]: CircleAlertIcon,
  [AgentVaultOauthStatus.NeedsAdditionalScopes]: CircleAlertIcon,
  [AgentVaultOauthStatus.NotConnected]: CircleDashedIcon
} as const;

export const OAuthStatusBadge = ({
  status,
  labels = OAUTH_STATUS_LABELS
}: {
  status: AgentVaultOauthStatus;
  labels?: Record<AgentVaultOauthStatus, string>;
}) => {
  const Icon = OAUTH_STATUS_ICONS[status];
  return (
    <Badge variant={OAUTH_STATUS_VARIANTS[status]}>
      <Icon />
      {labels[status]}
    </Badge>
  );
};

const TONE_CLASS = { danger: "[&>svg]:text-danger", warning: "[&>svg]:text-warning" } as const;

export const Status = ({
  icon,
  tone,
  title,
  children
}: {
  icon?: ReactNode;
  tone?: "warning" | "danger";
  title: ReactNode;
  children?: ReactNode;
}) => (
  <div className="flex min-w-0 flex-col gap-0.5">
    <span
      className={twMerge(
        "flex items-center gap-1.5 text-sm text-foreground [&>svg]:size-3.5 [&>svg]:shrink-0",
        tone && TONE_CLASS[tone]
      )}
    >
      {icon}
      {title}
    </span>
    {children && <span className="text-xs text-muted">{children}</span>}
  </div>
);

export const Scopes = ({ granted, requested }: { granted: string[]; requested: string[] }) => (
  <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
    <span className="text-muted">Scopes</span>
    {granted.length ? (
      <ExpandableValueList values={granted} />
    ) : (
      <span className="text-muted">None</span>
    )}
    {requested.length > 0 && (
      <>
        <span className="text-muted">Requested</span>
        <ExpandableValueList values={requested} className="text-warning" />
      </>
    )}
  </div>
);
