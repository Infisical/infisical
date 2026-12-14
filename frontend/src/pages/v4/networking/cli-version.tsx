import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { SmallText, StatusText } from "@infisical/cipher/ui/text";
import { Tooltip } from "@infisical/cipher/ui/tooltip";
import { format } from "date-fns";

import type { TGatewayV2 } from "@app/hooks/api/gateways-v2/types";
import { formatGatewayCliVersion } from "@app/hooks/api/gateways-v2/utils";

import { Dash } from "../access/org/detail-parts";
import { Muted } from "../access/ui";
import { isGatewayRegistered } from "./health";
import { Hint, HintCard } from "./hint-card";

const GATEWAY_UPDATE_DOCS =
  "https://infisical.com/docs/documentation/platform/gateways/gateway-deployment#update-a-gateway";

const OLDEST_REPORTING_VERSION = "Older than v0.43.131";

export const gatewayCliVersionText = (gateway: TGatewayV2) => {
  if (!gateway.cliVersionReportedAt) return "";
  return gateway.cliVersion
    ? formatGatewayCliVersion(gateway.cliVersion)
    : OLDEST_REPORTING_VERSION;
};

const reportedAtText = (reportedAt: string) =>
  `Reported by the gateway on ${format(new Date(reportedAt), "PPpp")}.`;

const ReportedCliVersion = ({ gateway }: { gateway: TGatewayV2 }) => {
  if (gateway.cliVersionReportedAt && gateway.cliVersion)
    return (
      <Tooltip content={reportedAtText(gateway.cliVersionReportedAt)}>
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
    <HintCard
      align="center"
      trigger={
        <StatusText tone="warn" icon="alert">
          <Hint>{gatewayCliVersionText(gateway)}</Hint>
        </StatusText>
      }
    >
      <Stack gap={4}>
        <Inline gap={4} align="center" wrap={false}>
          <StatusText tone="warn" icon="alert" size="md">
            Update recommended
          </StatusText>
          <DocumentationLink href={GATEWAY_UPDATE_DOCS} subject="updating a gateway" />
        </Inline>
        <SmallText muted>
          {`Update this gateway to Infisical CLI ${formatGatewayCliVersion(gateway.recommendedCliVersion)}.`}
        </SmallText>
        {gateway.cliVersion && gateway.cliVersionReportedAt && (
          <SmallText muted>{reportedAtText(gateway.cliVersionReportedAt)}</SmallText>
        )}
      </Stack>
    </HintCard>
  );
};
