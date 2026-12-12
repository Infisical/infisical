import { format } from "date-fns";
import { TriangleAlertIcon } from "lucide-react";

import { Tooltip, TooltipContent, TooltipTrigger } from "@app/components/v3";
import { TGatewayV2 } from "@app/hooks/api/gateways-v2/types";
import { formatGatewayCliVersion, getLastSeenHeartbeat } from "@app/hooks/api/gateways-v2/utils";

export const isGatewayUnregistered = (gateway: TGatewayV2) =>
  !getLastSeenHeartbeat(gateway) &&
  gateway.heartbeatTTL === null &&
  gateway.directAddress === null &&
  gateway.relayId === null;

const ReportedCliVersion = ({ gateway }: { gateway: TGatewayV2 }) => {
  if (gateway.cliVersionReportedAt) {
    if (gateway.cliVersion) {
      return (
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="cursor-default font-mono text-xs">
              {formatGatewayCliVersion(gateway.cliVersion)}
            </span>
          </TooltipTrigger>
          <TooltipContent className="max-w-xs">
            {`Reported by the gateway on ${format(new Date(gateway.cliVersionReportedAt), "PPpp")}.`}
          </TooltipContent>
        </Tooltip>
      );
    }

    // A report with no version comes only from a CLI release too old to send one.
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="cursor-default text-muted">Older than v0.43.131</span>
        </TooltipTrigger>
        <TooltipContent className="max-w-xs">
          This gateway runs an Infisical CLI release that doesn&apos;t report its version. Upgrade
          it to v0.43.131 or later to see the exact version here.
        </TooltipContent>
      </Tooltip>
    );
  }

  if (isGatewayUnregistered(gateway)) return <span className="text-muted">—</span>;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="cursor-default text-muted">—</span>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs">
        The gateway hasn&apos;t reported its Infisical CLI version yet.
      </TooltipContent>
    </Tooltip>
  );
};

export const GatewayCliVersion = ({ gateway }: { gateway: TGatewayV2 }) => {
  if (!gateway.recommendedCliVersion) return <ReportedCliVersion gateway={gateway} />;

  return (
    <span className="inline-flex items-center gap-1.5">
      <ReportedCliVersion gateway={gateway} />
      <Tooltip>
        <TooltipTrigger asChild>
          {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex */}
          <span tabIndex={0} role="img" aria-label="Update recommended" className="inline-flex">
            <TriangleAlertIcon className="size-3.5 shrink-0 text-warning" />
          </span>
        </TooltipTrigger>
        <TooltipContent className="max-w-xs">
          {`Update recommended. Upgrade the Infisical CLI on this gateway's host to ${formatGatewayCliVersion(gateway.recommendedCliVersion)} and restart the gateway.`}
        </TooltipContent>
      </Tooltip>
    </span>
  );
};
