import type { ReactNode } from "react";
import { Badge } from "@infisical/cipher/ui/badge";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@infisical/cipher/ui/card";
import { DataTable } from "@infisical/cipher/ui/data-table";
import { Icon } from "@infisical/cipher/ui/icon";
import { Stack } from "@infisical/cipher/ui/layout";
import { NameLine } from "@infisical/cipher/ui/name-line";
import { RowLink } from "@infisical/cipher/ui/row-link";
import { StatusText, Text } from "@infisical/cipher/ui/text";

import {
  AgentVaultSessionScope,
  AgentVaultSessionSource,
  AgentVaultSessionStatus
} from "@app/hooks/api/agentVault/enums";

import { useV4Adapter } from "../../data/adapters";
import { appOfRow } from "../AgentVaultConnectedAppsPage/connections";
import { actorName } from "../AgentVaultSessionsPage/sessions";
import {
  accessText,
  appAccessOf,
  ServiceChips,
  SkillChips,
  startedText,
  tokenStatus,
  useAccessTokens,
  useAppAccess
} from "./agent-connections";
import { activityLink, CountLink, connectionsLink } from "./cross-links";
import { McpAppMedia } from "./mcp-app";

// Prototype: what each demo member was granted. Admins can use everything, so they aren't listed.
const GRANTED: Record<string, { services: string[]; skills: string[] }> = {
  Akhil: {
    services: ["zendesk", "orders-db", "stripe-test", "internal-billing"],
    skills: ["refund-lookup"]
  },
  "Adrian Kahali": { services: ["github-api", "sentry", "linear-mcp"], skills: [] },
  "Scott Wilson": {
    services: ["github-api", "linear-mcp", "notion-mcp"],
    skills: ["release-notes"]
  },
  Tony: { services: ["notion-mcp", "gmail-mcp", "google-calendar"], skills: [] },
  Daniel: { services: ["github-api", "linear-mcp"], skills: [] },
  apollo: { services: ["zendesk", "orders-db", "stripe-test"], skills: ["refund-lookup"] },
  "nightly-evals": { services: ["github-api", "sentry"], skills: [] },
  "ci-release-agent": { services: ["github-api", "build-server"], skills: ["release-notes"] }
};

const SHOWN_RUNS = 5;

type TConnectionRow = {
  id: string;
  name: string;
  media: ReactNode;
  onBehalfOf?: string;
  access: string;
  lastUsedAt: string | null;
};

// On a bot's page its on-behalf-of tokens all share its name; the person tells them apart.
const onBehalfOfBadge = (row: TConnectionRow) =>
  row.onBehalfOf ? (
    <Badge tone="soft" size="sm" collapse>
      {`On behalf of ${row.onBehalfOf}`}
    </Badge>
  ) : undefined;

// For an Agent Vault project, a person's or machine identity's page answers what they can use, what they
// have connected, and what their agents have been doing, each with a way into the full list.
export const IdentityAgentVaultSections = ({
  orgId,
  projectId,
  name,
  isAdmin
}: {
  orgId: string;
  projectId: string;
  name: string;
  isAdmin: boolean;
}) => {
  const tokens = useAccessTokens();
  const appAccess = useAppAccess();
  const agentVault = useV4Adapter("agentVault");
  const { data: apps } = agentVault.useSessions(orgId, projectId, {
    scope: AgentVaultSessionScope.All,
    sources: [AgentVaultSessionSource.App],
    statuses: [AgentVaultSessionStatus.Active],
    limit: 100,
    offset: 0
  });

  const connections: TConnectionRow[] = [
    ...tokens
      .filter((token) => token.owner === name && tokenStatus(token) === "active")
      .map((token) => ({
        id: token.id,
        name: token.name,
        media: <Icon name="key" size={16} label="Access token" />,
        onBehalfOf: token.onBehalfOf,
        access: accessText(token),
        lastUsedAt: token.lastUsedAt
      })),
    ...(apps?.sessions ?? [])
      .filter((session) => actorName(session.actor) === name)
      .map((session) => ({
        id: session.id,
        name: session.client?.name ?? "MCP app",
        media: <McpAppMedia app={appOfRow(session)} />,
        access: accessText(appAccessOf(appAccess, session.id, session.client?.name)),
        lastUsedAt: new Date(Date.now() - 4 * 60_000).toISOString()
      }))
  ];
  // Every run of this identity's agents, newest first, including agents since revoked or expired.
  const recent = tokens
    .filter((token) => token.owner === name)
    .flatMap((token) => token.runs.map((entry) => ({ token, run: entry })))
    .sort((a, b) => Date.parse(b.run.startedAt) - Date.parse(a.run.startedAt))
    .slice(0, SHOWN_RUNS);
  const granted = GRANTED[name] ?? { services: [], skills: [] };

  return (
    <Stack gap={24}>
      <Card variant="framed">
        <CardHeader>
          <CardTitle>Can use</CardTitle>
        </CardHeader>
        <CardContent>
          {isAdmin ? (
            <Text muted>Every service and skill in this project. Admins can use everything.</Text>
          ) : (
            <Stack gap={12}>
              <Stack gap={6}>
                <Text muted>Services</Text>
                <ServiceChips projectId={projectId} names={granted.services} />
              </Stack>
              <Stack gap={6}>
                <Text muted>Skills</Text>
                <SkillChips projectId={projectId} names={granted.skills} />
              </Stack>
            </Stack>
          )}
        </CardContent>
      </Card>

      <Card variant="framed">
        <CardHeader>
          <CardTitle>{`Agents (${connections.length})`}</CardTitle>
          <CardAction>
            <CountLink link={connectionsLink(orgId, projectId, { identity: name })}>
              View all
            </CountLink>
          </CardAction>
        </CardHeader>
        <CardContent>
          {connections.length ? (
            <DataTable
              label={`${name}'s agents`}
              rows={connections}
              getRowId={(row) => row.id}
              rowLabel={(row) => row.name}
              columns={[
                {
                  id: "agent",
                  header: "Agent",
                  primary: true,
                  grow: true,
                  minWidth: 180,
                  text: (row) => row.name,
                  render: (row) => (
                    <NameLine media={row.media} badges={onBehalfOfBadge(row)}>
                      <RowLink link={activityLink(orgId, projectId, row.id)}>{row.name}</RowLink>
                    </NameLine>
                  )
                },
                { id: "access", header: "Can access", width: 180, render: (row) => row.access },
                {
                  id: "lastUsed",
                  header: "Last used",
                  width: 130,
                  render: (row) => (row.lastUsedAt ? startedText(row.lastUsedAt) : "Never")
                }
              ]}
            />
          ) : (
            <Text muted>No agents connected.</Text>
          )}
        </CardContent>
      </Card>

      <Card variant="framed">
        <CardHeader>
          <CardTitle>Recent activity</CardTitle>
        </CardHeader>
        <CardContent>
          {recent.length ? (
            <DataTable
              label={`${name}'s recent activity`}
              rows={recent}
              getRowId={(row) => row.run.id}
              rowLabel={(row) => row.run.path.join(" / ") || row.token.name}
              columns={[
                {
                  id: "activity",
                  header: "Scope",
                  primary: true,
                  grow: true,
                  minWidth: 180,
                  text: (row) => row.run.path.join(" / ") || "No scope",
                  render: (row) => (
                    <RowLink link={activityLink(orgId, projectId, row.token.id)} opens="panel">
                      {row.run.path.length ? row.run.path.join(" / ") : <Text muted>No scope</Text>}
                    </RowLink>
                  )
                },
                { id: "agent", header: "Agent", width: 170, render: (row) => row.token.name },
                {
                  id: "started",
                  header: "Started",
                  width: 150,
                  render: (row) => startedText(row.run.startedAt)
                },
                {
                  id: "status",
                  header: "Status",
                  width: 110,
                  render: (row) =>
                    row.run.endedAt ? (
                      <StatusText tone="neutral" icon="clock">
                        Ended
                      </StatusText>
                    ) : (
                      <StatusText tone="ok" icon="check-c">
                        Running
                      </StatusText>
                    )
                }
              ]}
            />
          ) : (
            <Text muted>No activity yet.</Text>
          )}
        </CardContent>
      </Card>
    </Stack>
  );
};
