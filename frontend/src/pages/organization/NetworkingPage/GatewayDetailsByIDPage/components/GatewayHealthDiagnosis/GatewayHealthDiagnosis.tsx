import { formatDistanceToNow } from "date-fns";
import { CircleXIcon, TriangleAlertIcon } from "lucide-react";

import {
  Alert,
  AlertDescription,
  AlertTitle,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Code
} from "@app/components/v3";
import { TGatewayV2WithAuthMethod } from "@app/hooks/api/gateways-v2/types";
import { getGatewayDiagnosis } from "@app/hooks/api/gateways-v2/utils";

const relativeTime = (at: string) => formatDistanceToNow(new Date(at), { addSuffix: true });

export const GatewayHealthDiagnosis = ({ gateway }: { gateway: TGatewayV2WithAuthMethod }) => {
  const { show, healthy, findings, summary, doctorCommand } = getGatewayDiagnosis(gateway);
  if (!show) return null;

  return (
    <Card className="w-full">
      <CardHeader className="border-b">
        <CardTitle>{healthy ? "Connection Problems" : "Why This Gateway Is Unhealthy"}</CardTitle>
        <CardDescription>{summary}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {findings.length ? (
          findings.map((finding) => (
            <Alert key={`${finding.source}-${finding.title}`} variant="danger">
              <CircleXIcon />
              <AlertTitle>{finding.title}</AlertTitle>
              <AlertDescription>
                {finding.hint ? <p>{finding.hint}</p> : null}
                {finding.message ? (
                  <p className="font-mono text-xs break-all">{finding.message}</p>
                ) : null}
                <p className="text-xs">
                  {finding.source === "gateway"
                    ? "Reported by the gateway"
                    : "Checked by Infisical"}{" "}
                  {relativeTime(finding.at)}
                </p>
              </AlertDescription>
            </Alert>
          ))
        ) : (
          <Alert variant="warning">
            <TriangleAlertIcon />
            <AlertTitle>No failure recorded</AlertTitle>
            <AlertDescription>
              Infisical hasn&apos;t heard from the gateway recently, but no failure was recorded.
              The gateway may be stopped, or cut off from Infisical.
            </AlertDescription>
          </Alert>
        )}
        {doctorCommand ? (
          <p className="text-sm text-muted">
            To check the connections from the gateway&apos;s host, run <Code>{doctorCommand}</Code>{" "}
            there. It needs no connection to Infisical.
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
};
