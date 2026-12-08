import { useState } from "react";
import { format } from "date-fns";
import {
  BanIcon,
  CircleCheckIcon,
  CircleXIcon,
  ClockIcon,
  type LucideIcon,
  PencilIcon,
  RefreshCwIcon,
  TriangleAlertIcon
} from "lucide-react";

import { OrgPermissionCan } from "@app/components/permissions";
import {
  Badge,
  Detail,
  DetailLabel,
  DetailValue,
  IconButton,
  type TBadgeProps,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import {
  OrgGatewayPermissionActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import { TGatewayV2 } from "@app/hooks/api/gateways-v2/types";
import {
  formatGatewayCliVersion,
  getGatewayUpdateState,
  TGatewayUpdateState,
  TGatewayUpdateStateKind
} from "@app/hooks/api/gateways-v2/utils";

import { GatewayVersionDialog } from "./GatewayVersionDialog";

const UPDATE_STATE_BADGES: Record<
  TGatewayUpdateStateKind,
  { label: string; variant: TBadgeProps["variant"]; Icon: LucideIcon }
> = {
  "organization-off": { label: "Off for Org", variant: "neutral", Icon: BanIcon },
  "update-manually": { label: "Update Manually", variant: "warning", Icon: TriangleAlertIcon },
  "host-off": { label: "Off on Host", variant: "warning", Icon: TriangleAlertIcon },
  failed: { label: "Update Failed", variant: "danger", Icon: CircleXIcon },
  updating: { label: "Updating", variant: "info", Icon: RefreshCwIcon },
  "update-pending": { label: "Update Pending", variant: "info", Icon: ClockIcon },
  "up-to-date": { label: "Up to Date", variant: "success", Icon: CircleCheckIcon }
};

const GatewayUpdateStatus = ({ state }: { state: TGatewayUpdateState }) => {
  const { label, variant, Icon } = UPDATE_STATE_BADGES[state.kind];
  const badge = (
    <Badge variant={variant} iconPosition="left" className="cursor-default">
      <Icon />
      {label}
    </Badge>
  );

  if (!state.detail) return badge;

  return (
    <Tooltip>
      <TooltipTrigger asChild>{badge}</TooltipTrigger>
      <TooltipContent className="max-w-xs">{state.detail}</TooltipContent>
    </Tooltip>
  );
};

const RunningVersion = ({ gateway }: { gateway: TGatewayV2 }) => {
  if (!gateway.cliVersionReportedAt) return null;

  // A report with no version comes only from a CLI release too old to send one.
  if (!gateway.cliVersion) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="cursor-default text-muted">(older than v0.43.131)</span>
        </TooltipTrigger>
        <TooltipContent className="max-w-xs">
          This gateway runs an Infisical CLI release that doesn&apos;t report its version. Upgrade
          it to v0.43.131 or later to see the exact version here.
        </TooltipContent>
      </Tooltip>
    );
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="cursor-default">
          (<span className="font-mono text-xs">{formatGatewayCliVersion(gateway.cliVersion)}</span>)
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs">
        {`The version the gateway runs, as it reported on ${format(new Date(gateway.cliVersionReportedAt), "PPpp")}.`}
      </TooltipContent>
    </Tooltip>
  );
};

const VersionMode = ({ gateway }: { gateway: TGatewayV2 }) => {
  const { mode, pinnedVersion } = gateway.autoUpdate;
  if (mode === "pinned" && pinnedVersion) {
    return (
      <span>
        Pinned to <span className="font-mono text-xs">v{pinnedVersion}</span>
      </span>
    );
  }
  return <span>{mode === "manual" ? "Manual updates" : "Latest release"}</span>;
};

export const GatewayVersionDetail = ({ gateway }: { gateway: TGatewayV2 }) => {
  const [isVersionDialogOpen, setIsVersionDialogOpen] = useState(false);

  const { mode, pinnedVersion } = gateway.autoUpdate;
  const updateState = getGatewayUpdateState(gateway);

  return (
    <>
      <Detail>
        <DetailLabel>Version</DetailLabel>
        <DetailValue className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
          <span>
            <VersionMode gateway={gateway} />
            {!(mode === "pinned" && gateway.cliVersion === pinnedVersion) && (
              <>
                {" "}
                <RunningVersion gateway={gateway} />
              </>
            )}
          </span>
          <span className="flex items-center gap-x-1.5">
            {updateState && <GatewayUpdateStatus state={updateState} />}
            <OrgPermissionCan
              I={OrgGatewayPermissionActions.EditGateways}
              a={OrgPermissionSubjects.Gateway}
            >
              {(isAllowed) => (
                <IconButton
                  aria-label="Edit version"
                  variant="ghost-muted"
                  size="xs"
                  isDisabled={!isAllowed}
                  onClick={() => setIsVersionDialogOpen(true)}
                >
                  <PencilIcon />
                </IconButton>
              )}
            </OrgPermissionCan>
          </span>
        </DetailValue>
      </Detail>
      <GatewayVersionDialog
        isOpen={isVersionDialogOpen}
        onOpenChange={setIsVersionDialogOpen}
        gateway={gateway}
      />
    </>
  );
};
