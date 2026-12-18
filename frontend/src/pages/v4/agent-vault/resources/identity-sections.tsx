import { Badge } from "@infisical/cipher/ui/badge";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@infisical/cipher/ui/card";
import { DataTable } from "@infisical/cipher/ui/data-table";
import { Stack } from "@infisical/cipher/ui/layout";
import { StatusText, Text } from "@infisical/cipher/ui/text";
import { useNavigate } from "@tanstack/react-router";

import {
  AgentVaultSessionScope,
  AgentVaultSessionSource,
  AgentVaultSessionStatus
} from "@app/hooks/api/agentVault/enums";

import { useV4Adapter } from "../../data/adapters";
import { actorName, SESSION_STATUS } from "../AgentVaultSessionsPage/sessions";
import {
  accessText,
  appAccessOf,
  ServiceChips,
  SkillChips,
  startedText,
  useAccessTokens,
  useAppAccess
} from "./agent-connections";
import { CountLink, connectionsLink, sessionsLink } from "./cross-links";

// Prototype: what each demo member was granted. Admins can use everything, so they aren't listed.
const GRANTED: Record<string, { services: string[]; skills: string[] }> = {
  "Marcus Webb": { services: ["github-api", "build-server"], skills: [] },
  "Priya Raman": {
    services: ["zendesk", "orders-db", "stripe-test", "internal-billing"],
    skills: ["refund-lookup"]
  },
  "Diego Alvarez": { services: ["datadog-us5", "sentry", "jira-cloud"], skills: ["incident-triage"] },
  "support-triage-bot": { services: ["zendesk", "orders-db"], skills: [] },
  "nightly-eval-runner": { services: ["github-api", "sentry"], skills: [] },
  "ci-release-agent": { services: ["github-api", "build-server"], skills: ["release-notes"] }
};

const SHOWN_SESSIONS = 5;

type TConnectionRow = {
  id: string;
  name: string;
  through: "token" | "app";
  access: string;
  lastUsedAt: string | null;
};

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
  const navigate = useNavigate();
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
  const { data: runs } = agentVault.useSessions(orgId, projectId, {
    scope: AgentVaultSessionScope.All,
    limit: 100,
    offset: 0
  });

  const connections: TConnectionRow[] = [
    ...tokens
      .filter((token) => token.owner === name)
      .map((token) => ({
        id: token.id,
        name: token.name,
        through: "token" as const,
        access: accessText(token),
        lastUsedAt: token.lastUsedAt
      })),
    ...(apps?.sessions ?? [])
      .filter((session) => actorName(session.actor) === name)
      .map((session) => ({
        id: session.id,
        name: session.client?.name ?? "MCP app",
        through: "app" as const,
        access: accessText(appAccessOf(appAccess, session.id, session.client?.name)),
        lastUsedAt: new Date(Date.now() - 4 * 60_000).toISOString()
      }))
  ];
  const sessions = (runs?.sessions ?? [])
    .filter((session) => actorName(session.actor) === name)
    .slice(0, SHOWN_SESSIONS);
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
          <CardTitle>{`Agent connections (${connections.length})`}</CardTitle>
          <CardAction>
            <CountLink link={connectionsLink(orgId, projectId, { identity: name })}>
              View all
            </CountLink>
          </CardAction>
        </CardHeader>
        <CardContent>
          {connections.length ? (
            <DataTable
              label={`${name}'s agent connections`}
              rows={connections}
              getRowId={(row) => row.id}
              rowLabel={(row) => row.name}
              onRowActivate={(row) =>
                navigate({
                  ...connectionsLink(orgId, projectId, {}),
                  search: { connectionId: row.id }
                })
              }
              columns={[
                {
                  id: "agent",
                  header: "Agent",
                  primary: true,
                  grow: true,
                  minWidth: 180,
                  text: (row) => row.name,
                  render: (row) => row.name
                },
                {
                  id: "through",
                  header: "Connected through",
                  width: 170,
                  render: (row) => (
                    <Badge
                      tone={row.through === "token" ? "ok" : "info"}
                      icon={row.through === "token" ? "key" : "globe"}
                    >
                      {row.through === "token" ? "Access token" : "MCP gateway"}
                    </Badge>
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
          <CardTitle>Recent sessions</CardTitle>
          <CardAction>
            <CountLink link={sessionsLink(orgId, projectId, { identity: name })}>View all</CountLink>
          </CardAction>
        </CardHeader>
        <CardContent>
          {sessions.length ? (
            <DataTable
              label={`${name}'s recent sessions`}
              rows={sessions}
              getRowId={(row) => row.id}
              rowLabel={(row) => row.label ?? "Unnamed session"}
              onRowActivate={(row) =>
                navigate({
                  ...sessionsLink(orgId, projectId, {}),
                  search: { sessionId: row.id }
                })
              }
              columns={[
                {
                  id: "session",
                  header: "Session",
                  primary: true,
                  grow: true,
                  minWidth: 180,
                  text: (row) => row.label ?? "Unnamed",
                  render: (row) => row.label ?? <Text muted>Unnamed</Text>
                },
                {
                  id: "started",
                  header: "Started",
                  width: 150,
                  render: (row) => startedText(row.createdAt)
                },
                {
                  id: "status",
                  header: "Status",
                  width: 120,
                  render: (row) => {
                    const { label, tone, icon } = SESSION_STATUS[row.status];
                    return (
                      <StatusText tone={tone} icon={icon}>
                        {label}
                      </StatusText>
                    );
                  }
                }
              ]}
            />
          ) : (
            <Text muted>No sessions yet.</Text>
          )}
        </CardContent>
      </Card>
    </Stack>
  );
};
