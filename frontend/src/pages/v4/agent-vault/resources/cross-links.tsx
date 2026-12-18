import type { ReactNode } from "react";
import { Button } from "@infisical/cipher/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@infisical/cipher/ui/card";
import { Icon } from "@infisical/cipher/ui/icon";
import { Stack } from "@infisical/cipher/ui/layout";
import { Link, useParams } from "@tanstack/react-router";

import {
  ProjectPermissionIdentityActions,
  ProjectPermissionMemberActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import {
  AgentVaultSessionScope,
  AgentVaultSessionSource,
  AgentVaultSessionStatus
} from "@app/hooks/api/agentVault/enums";

import { useProjectPermission } from "../../access/permissions";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import { actorName } from "../AgentVaultSessionsPage/sessions";
import { appAccessOf, useAccessTokens, useAppAccess } from "./agent-connections";

// Every Agent Vault page follows three rules: a name links to that thing, a count links to the list behind it,
// and that list's filters live in the URL so the link lands already filtered.

export type TConnectionsFilter = {
  identity?: string;
  service?: string;
  skill?: string;
  through?: "app" | "token";
  q?: string;
};

export type TSessionsFilter = { identity?: string; service?: string; connection?: string };

export const connectionsLink = (orgId: string, projectId: string, filter: TConnectionsFilter) => ({
  to: v4Path("/organizations/$orgId/projects/agent-vault/$projectId/agent-connections"),
  params: { orgId, projectId },
  search: filter
});

export const sessionsLink = (orgId: string, projectId: string, filter: TSessionsFilter) => ({
  to: v4Path("/organizations/$orgId/projects/agent-vault/$projectId/sessions"),
  params: { orgId, projectId },
  search: filter
});

// Prototype: the demo's adapters name people and machine identities differently, so links resolve by name.
const ACCESS_PAGES: Record<string, { kind: "member" | "identity"; id: string }> = {
  "Sarah Lin": { kind: "member", id: "avm-sarah" },
  "Marcus Webb": { kind: "member", id: "avm-marcus" },
  "Priya Raman": { kind: "member", id: "avm-priya" },
  "Diego Alvarez": { kind: "member", id: "avm-diego" },
  "support-triage-bot": { kind: "identity", id: "5c2e8a17-9d43-4b6f-a0e2-7f1b3c9d4e58" },
  "nightly-eval-runner": { kind: "identity", id: "8e4b1d26-3a7c-4f95-b1d8-2c6e9a0f7b31" },
  "ci-release-agent": { kind: "identity", id: "d71a5f39-2b84-4e0c-9f63-a4b8c1e2d7f0" }
};

const stop = (event: { stopPropagation: () => void }) => event.stopPropagation();

// A person's or machine identity's name, linking to their page in Access control.
export const IdentityLink = ({ name, children }: { name: string; children?: ReactNode }) => {
  const { orgId = "", projectId = "" } = useParams({ strict: false }) as {
    orgId?: string;
    projectId?: string;
  };
  const { permission } = useProjectPermission(projectId);
  const page = ACCESS_PAGES[name];
  // Members can't open Access control, so for them a name stays plain text instead of leading to a locked page.
  const canOpen =
    page?.kind === "identity"
      ? permission.can(ProjectPermissionIdentityActions.Read, ProjectPermissionSub.Identity)
      : permission.can(ProjectPermissionMemberActions.Read, ProjectPermissionSub.Member);
  if (!page || !canOpen) return <span>{children ?? name}</span>;
  const link =
    page.kind === "member"
      ? {
          to: v4Path("/organizations/$orgId/projects/agent-vault/$projectId/members/$membershipId"),
          params: { orgId, projectId, membershipId: page.id }
        }
      : {
          to: v4Path("/organizations/$orgId/projects/agent-vault/$projectId/identities/$identityId"),
          params: { orgId, projectId, identityId: page.id }
        };
  return (
    <Button variant="link" underline="hover" asChild style={{ maxWidth: "100%" }}>
      <Link {...link} onClick={stop}>
        <span className="truncate">{children ?? name}</span>
      </Link>
    </Button>
  );
};

// A count that opens the list it counted, already filtered.
export const CountLink = ({
  link,
  children
}: {
  link: ReturnType<typeof connectionsLink> | ReturnType<typeof sessionsLink>;
  children: ReactNode;
}) => (
  <Button variant="link" underline="hover" asChild>
    <Link {...link} onClick={stop}>
      {children}
    </Link>
  </Button>
);

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

export const connectionsText = (count: number) => plural(count, "connection", "connections");

// Prototype: counts every connection in the project, access tokens and MCP apps alike.
export const useConnectionCounts = (orgId: string, projectId: string) => {
  const tokens = useAccessTokens();
  const appAccess = useAppAccess();
  const { data } = useV4Adapter("agentVault").useSessions(orgId, projectId, {
    scope: AgentVaultSessionScope.All,
    sources: [AgentVaultSessionSource.App],
    statuses: [AgentVaultSessionStatus.Active],
    limit: 100,
    offset: 0
  });
  const apps = (data?.sessions ?? []).map((session) => ({
    owner: actorName(session.actor),
    appName: session.client?.name ?? "",
    access: appAccessOf(appAccess, session.id, session.client?.name)
  }));
  const all = [
    ...tokens.map((token) => ({ owner: token.owner, appName: "", access: token })),
    ...apps
  ];
  return {
    byIdentity: (name: string) => all.filter((entry) => entry.owner === name).length,
    byService: (name: string) =>
      all.filter((entry) => entry.access.allServices || entry.access.services.includes(name)).length,
    bySkill: (name: string) =>
      all.filter((entry) => entry.access.allSkills || entry.access.skills.includes(name)).length,
    byApp: (appName: string) => apps.filter((entry) => entry.appName === appName).length
  };
};

// On a person's or machine identity's Access control page: what they have connected, and what ran.
export const IdentityAgentVaultCard = ({
  orgId,
  projectId,
  name
}: {
  orgId: string;
  projectId: string;
  name: string;
}) => {
  const counts = useConnectionCounts(orgId, projectId);
  return (
    <Card variant="framed">
      <CardHeader>
        <CardTitle>Agent Vault</CardTitle>
      </CardHeader>
      <CardContent>
        <Stack gap={8} align="start">
          <CountLink link={connectionsLink(orgId, projectId, { identity: name })}>
            <Icon name="key" />
            {connectionsText(counts.byIdentity(name))}
          </CountLink>
          <CountLink link={sessionsLink(orgId, projectId, { identity: name })}>
            <Icon name="history" />
            Sessions
          </CountLink>
        </Stack>
      </CardContent>
    </Card>
  );
};
