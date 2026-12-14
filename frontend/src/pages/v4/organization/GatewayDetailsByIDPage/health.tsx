import { Alert } from "@infisical/cipher/ui/alert";
import { Card } from "@infisical/cipher/ui/card";
import { Code } from "@infisical/cipher/ui/code";
import { Stack } from "@infisical/cipher/ui/layout";
import { Meta, SmallText, Text } from "@infisical/cipher/ui/text";
import { formatDistanceToNow } from "date-fns";

import type { TGatewayV2WithAuthMethod } from "@app/hooks/api/gateways-v2/types";
import { getGatewayDiagnosis } from "@app/hooks/api/gateways-v2/utils";

const relativeTime = (at: string) => formatDistanceToNow(new Date(at), { addSuffix: true });

export const GatewayHealthDiagnosisCard = ({ gateway }: { gateway: TGatewayV2WithAuthMethod }) => {
  const { show, healthy, findings, summary, doctorCommand } = getGatewayDiagnosis(gateway);
  if (!show) return null;

  return (
    <Card
      title={healthy ? "Connection problems" : "Why this gateway is unhealthy"}
      description={summary}
    >
      <Stack gap={12}>
        {findings.length ? (
          findings.map((finding) => (
            <Alert key={`${finding.source}-${finding.title}`} tone="bad" title={finding.title}>
              <Stack gap={4}>
                {finding.hint && <Text>{finding.hint}</Text>}
                {finding.message && <Meta mono>{finding.message}</Meta>}
                <SmallText muted>
                  {finding.source === "gateway"
                    ? "Reported by the gateway"
                    : "Checked by Infisical"}{" "}
                  {relativeTime(finding.at)}
                </SmallText>
              </Stack>
            </Alert>
          ))
        ) : (
          <Alert tone="warn" title="No failure recorded">
            Infisical hasn&apos;t heard from the gateway recently, but no failure was recorded. The
            gateway may be stopped, or cut off from Infisical.
          </Alert>
        )}
        {doctorCommand && (
          <SmallText muted>
            To check the connections from the gateway&apos;s host, run <Code>{doctorCommand}</Code>{" "}
            there. It needs no connection to Infisical.
          </SmallText>
        )}
      </Stack>
    </Card>
  );
};
