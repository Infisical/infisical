import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Stack } from "@infisical/cipher/ui/layout";
import { DataList } from "@infisical/cipher/ui/list";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle
} from "@infisical/cipher/ui/sheet";
import { formatDistanceToNow } from "date-fns";

import { AlertChannelType } from "@app/hooks/api/alerts/types";
import {
  PkiAlertChannelTypeV2,
  PkiAlertEventTypeV2,
  PkiFilterFieldV2,
  PkiFilterOperatorV2,
  type TPkiAlertV2,
  type TPkiFilterRuleV2
} from "@app/hooks/api/pkiAlertsV2/types";

import { formatDate } from "../../access/roles";
import { formatAlertBefore } from "../ApplicationDetailsByIDPage/shared";
import { ChannelTypeLabel } from "./alert-channels";

const ago = (date: string) => formatDistanceToNow(new Date(date), { addSuffix: true });

const legacyChannelType: Record<PkiAlertChannelTypeV2, AlertChannelType> = {
  [PkiAlertChannelTypeV2.EMAIL]: AlertChannelType.Email,
  [PkiAlertChannelTypeV2.WEBHOOK]: AlertChannelType.Webhook,
  [PkiAlertChannelTypeV2.SLACK]: AlertChannelType.Slack,
  [PkiAlertChannelTypeV2.PAGERDUTY]: AlertChannelType.PagerDuty
};

export const legacyEventLabel: Record<PkiAlertEventTypeV2, string> = {
  [PkiAlertEventTypeV2.EXPIRATION]: "Certificate expiration",
  [PkiAlertEventTypeV2.RENEWAL]: "Certificate renewal",
  [PkiAlertEventTypeV2.ISSUANCE]: "Certificate issuance",
  [PkiAlertEventTypeV2.REVOCATION]: "Certificate revocation"
};

const filterFieldLabel: Record<PkiFilterFieldV2, string> = {
  [PkiFilterFieldV2.COMMON_NAME]: "Common name",
  [PkiFilterFieldV2.PROFILE_NAME]: "Profile",
  [PkiFilterFieldV2.SAN]: "SAN",
  [PkiFilterFieldV2.INCLUDE_CAS]: "Include CAs"
};

const filterOperatorLabel: Record<PkiFilterOperatorV2, string> = {
  [PkiFilterOperatorV2.EQUALS]: "is",
  [PkiFilterOperatorV2.CONTAINS]: "contains",
  [PkiFilterOperatorV2.STARTS_WITH]: "starts with",
  [PkiFilterOperatorV2.ENDS_WITH]: "ends with",
  [PkiFilterOperatorV2.MATCHES]: "matches"
};

const describeFilter = ({ field, operator, value }: TPkiFilterRuleV2) => {
  const label = filterFieldLabel[field] ?? field;
  if (typeof value === "boolean") return `${label}: ${value ? "Yes" : "No"}`;
  const shown = Array.isArray(value) ? value.join(", ") : value;
  return `${label} ${filterOperatorLabel[operator] ?? operator} ${shown}`;
};

export const LastRun = ({ ok, at, error }: { ok: boolean; at: string; error?: string | null }) => (
  <Badge tone={ok ? "ok" : "bad"} dot reason={ok ? undefined : error || undefined}>
    {`${ok ? "Sent" : "Failed"} ${ago(at)}`}
  </Badge>
);

export const LegacyAlertSheet = ({
  alert,
  onClose
}: {
  alert?: TPkiAlertV2;
  onClose: () => void;
}) => (
  <Sheet open={Boolean(alert)} onOpenChange={(open) => !open && onClose()}>
    <SheetContent>
      <SheetHeader>
        <SheetTitle>{alert?.name ?? "Legacy alert"}</SheetTitle>
      </SheetHeader>
      <SheetBody>
        {alert && (
          <DataList
            variant="props"
            density="compact"
            items={[
              ["Event", legacyEventLabel[alert.eventType] ?? alert.eventType],
              ["Status", alert.enabled ? "Enabled" : "Disabled"],
              [
                "Alert before",
                alert.eventType === PkiAlertEventTypeV2.EXPIRATION
                  ? formatAlertBefore(alert.alertBefore)
                  : "None"
              ],
              ["Description", alert.description || "None"],
              [
                "Channels",
                alert.channels.length ? (
                  <Stack key="channels" gap={4}>
                    {alert.channels.map((channel) => (
                      <ChannelTypeLabel
                        key={channel.id}
                        channelType={legacyChannelType[channel.channelType]}
                      />
                    ))}
                  </Stack>
                ) : (
                  "None"
                )
              ],
              [
                "Filters",
                alert.filters.length ? (
                  <Stack key="filters" gap={4}>
                    {alert.filters.map((filter) => (
                      <span key={`${filter.field}-${filter.operator}-${String(filter.value)}`}>
                        {describeFilter(filter)}
                      </span>
                    ))}
                  </Stack>
                ) : (
                  "None"
                )
              ],
              [
                "Last run",
                alert.lastRun ? (
                  <LastRun
                    key="last-run"
                    ok={alert.lastRun.status === "success"}
                    at={alert.lastRun.timestamp}
                    error={alert.lastRun.error}
                  />
                ) : (
                  "Never"
                )
              ],
              ["Created", formatDate(alert.createdAt)]
            ]}
          />
        )}
      </SheetBody>
      <SheetFooter>
        <Button variant="outline" onClick={onClose}>
          Close
        </Button>
      </SheetFooter>
    </SheetContent>
  </Sheet>
);
