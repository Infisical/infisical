import { StatusText } from "@infisical/cipher/ui/text";
import { Tooltip } from "@infisical/cipher/ui/tooltip";
import { format } from "date-fns";

import type { TGatewayV2 } from "@app/hooks/api/gateways-v2/types";
import { formatGatewayCliVersion } from "@app/hooks/api/gateways-v2/utils";

import { Dash } from "../access/org/detail-parts";
import { Muted } from "../access/ui";
import { isGatewayRegistered } from "./health";

const OLDEST_REPORTING_VERSION = "Older than v0.43.131";

export const gatewayCliVersionText = (gateway: TGatewayV2) => {
  if (!gateway.cliVersionReportedAt) return "";
  return gateway.cliVersion
    ? formatGatewayCliVersion(gateway.cliVersion)
    : OLDEST_REPORTING_VERSION;
};

const ReportedCliVersion = ({ gateway }: { gateway: TGatewayV2 }) => {
  if (gateway.cliVersionReportedAt && gateway.cliVersion)
    return (
      <Tooltip
        content={`Reported by the gateway on ${format(new Date(gateway.cliVersionReportedAt), "PPpp")}.`}
      >
        <span>{formatGatewayCliVersion(gateway.cliVersion)}</span>
      </Tooltip>
    );
  if (gateway.cliVersionReportedAt)
    return (
      <Tooltip content="This gateway runs an Infisical CLI release that doesn't report its version. Upgrade it to v0.43.131 or later to see the exact version here.">
        <span>
          <Muted>{OLDEST_REPORTING_VERSION}</Muted>
        </span>
      </Tooltip>
    );
  if (!isGatewayRegistered(gateway)) return <Dash />;
  return (
    <Tooltip content="The gateway hasn't reported its Infisical CLI version yet.">
      <span>
        <Dash />
      </span>
    </Tooltip>
  );
};

export const GatewayCliVersion = ({ gateway }: { gateway: TGatewayV2 }) => {
  if (!gateway.recommendedCliVersion) return <ReportedCliVersion gateway={gateway} />;
  return (
    <StatusText
      tone="warn"
      icon="alert"
      reason={`Update recommended. Upgrade the Infisical CLI on this gateway's host to ${formatGatewayCliVersion(gateway.recommendedCliVersion)} and restart the gateway.`}
    >
      {gatewayCliVersionText(gateway)}
    </StatusText>
  );
};
