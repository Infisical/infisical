import { useEffect, useState } from "react";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger
} from "@infisical/cipher/ui/accordion";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import { DataTable } from "@infisical/cipher/ui/data-table";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Inline, InlineGrow, InlineItem } from "@infisical/cipher/ui/layout";
import { Loader } from "@infisical/cipher/ui/loader";
import { RowLink } from "@infisical/cipher/ui/row-link";
import { Skeleton } from "@infisical/cipher/ui/skeleton";

import type {
  TDuplicatedSecretEntry,
  TDuplicatedSecretGroup
} from "@app/hooks/api/secretInsights/types";

import { errorMessage, failed } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { overviewLink, plural, updatesIn } from "./insights.utils";

const DuplicateGroups = ({
  orgId,
  projectId,
  groups
}: {
  orgId: string;
  projectId: string;
  groups: TDuplicatedSecretGroup[];
}) => (
  <Accordion type="multiple">
    {groups.map((group, groupIndex) => {
      const locations = new Set(
        group.secrets.map((secret) => `${secret.environment.slug}:${secret.secretPath}`)
      ).size;
      const value = `group-${groupIndex}`;
      return (
        <AccordionItem key={value} value={value}>
          <AccordionTrigger>
            <Inline gap={8} justify="between" wrap={false}>
              <InlineGrow>{group.secrets.length} secrets share an identical value</InlineGrow>
              <InlineItem shrink={false}>
                <Badge tone="soft">{plural(locations, "location")}</Badge>
              </InlineItem>
            </Inline>
          </AccordionTrigger>
          <AccordionContent>
            <DataTable<TDuplicatedSecretEntry>
              label={`Secrets in duplicate group ${groupIndex + 1}`}
              rows={group.secrets}
              getRowId={(entry) => `${entry.key}:${entry.environment.slug}:${entry.secretPath}`}
              rowLabel={(entry) => entry.key}
              stackBelow={480}
              columns={[
                {
                  id: "key",
                  header: "Secret Key",
                  primary: true,
                  grow: true,
                  mono: true,
                  wrap: true,
                  text: (entry) => entry.key,
                  render: (entry) => (
                    <RowLink
                      link={overviewLink(orgId, projectId, {
                        secretPath: entry.secretPath,
                        environments: [entry.environment.slug]
                      })}
                    >
                      {entry.key}
                    </RowLink>
                  )
                },
                {
                  id: "environment",
                  header: "Environment",
                  width: 160,
                  stack: "meta",
                  text: (entry) => entry.environment.name,
                  render: (entry) => <Badge tone="info">{entry.environment.name}</Badge>
                },
                {
                  id: "path",
                  header: "Path",
                  grow: true,
                  minWidth: 120,
                  mono: true,
                  wrap: true,
                  text: (entry) => entry.secretPath,
                  render: (entry) => entry.secretPath
                }
              ]}
            />
          </AccordionContent>
        </AccordionItem>
      );
    })}
  </Accordion>
);

const DetectionStatus = ({
  migrationStatus,
  message,
  triggered,
  isEnabling,
  onEnable
}: {
  migrationStatus?: string;
  message?: string;
  triggered: boolean;
  isEnabling: boolean;
  onEnable: () => void;
}) => {
  if (migrationStatus === "failed" && !isEnabling)
    return (
      <EmptyState
        size="sm"
        icon="alert-c"
        title="Couldn't index secrets"
        description={message ?? "Unknown error"}
        actions={
          <Button variant="outline" onClick={onEnable}>
            Retry
          </Button>
        }
      />
    );
  if ((triggered || migrationStatus === "pending") && migrationStatus !== "failed")
    return <Loader label="Indexing secrets for duplicate detection" />;
  return (
    <EmptyState
      size="sm"
      icon="copy"
      title="Duplicate detection is off"
      description="Finds secrets that share a value across environments and paths."
      actions={
        <Button variant="primary" loading={isEnabling} onClick={onEnable}>
          Enable Detection
        </Button>
      }
    />
  );
};

export const DuplicatedSecretsCard = ({
  orgId,
  projectId
}: {
  orgId: string;
  projectId: string;
}) => {
  const insights = useV4Adapter("secretInsights");
  const [triggered, setTriggered] = useState(false);
  const enableBlindIndex = insights.useEnableBlindIndex();
  const refreshDuplication = insights.useRefreshSecretsDuplication();
  const { data, isPending, error } = insights.useSecretsDuplication(projectId);
  const groups = data?.groups ?? [];
  const blindIndexEnabled = data?.secretBlindIndexEnabled ?? true;
  const { data: status } = insights.useBlindIndexStatus(projectId, {
    enabled: !isPending && !blindIndexEnabled
  });
  const migrationStatus = status?.status;

  useEffect(() => {
    if (migrationStatus === "completed" && !blindIndexEnabled) refreshDuplication(projectId);
  }, [migrationStatus, blindIndexEnabled, projectId, refreshDuplication]);

  const enable = async () => {
    setTriggered(true);
    try {
      await enableBlindIndex.mutateAsync({ projectId });
    } catch (enableError) {
      setTriggered(false);
      failed("Couldn't enable duplicate detection", enableError);
    }
  };

  let body;
  if (isPending) body = <Skeleton height={280} />;
  else if (error)
    body = (
      <EmptyState
        size="sm"
        icon="alert-c"
        title="Couldn't load duplicated secrets"
        description={errorMessage(error) ?? "Try again in a moment."}
      />
    );
  else if (!blindIndexEnabled)
    body = (
      <DetectionStatus
        migrationStatus={migrationStatus}
        message={status?.message}
        triggered={triggered}
        isEnabling={enableBlindIndex.isPending}
        onEnable={enable}
      />
    );
  else if (groups.length === 0)
    body = <EmptyState size="sm" icon="check-c" title="No duplicated secrets found" />;
  else body = <DuplicateGroups orgId={orgId} projectId={projectId} groups={groups} />;

  const refresh = updatesIn(data?.remainingTtl);
  return (
    <Card
      title="Duplicated Secrets"
      badges={refresh && blindIndexEnabled ? <Badge tone="soft">{refresh}</Badge> : undefined}
    >
      {body}
    </Card>
  );
};
