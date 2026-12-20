import type { ReactNode } from "react";
import { Button } from "@infisical/cipher/ui/button";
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
import { agentAccess, appAccessOf, useAgents, useAppAccess } from "./agent-connections";

// Every Agent Vault page follows three rules: a name links to that thing, a count links to the list behind it,
// and that list's filters live in the URL so the link lands already filtered.

export type TConnectionsFilter = {
  identity?: string;
  service?: string;
  skill?: string;
  through?: "app" | "token";
  q?: string;
};

export const connectionsLink = (orgId: string, projectId: string, filter: TConnectionsFilter) => ({
  to: v4Path("/organizations/$orgId/projects/agent-vault/$projectId/agents"),
  params: { orgId, projectId },
  search: filter
});

// An agent's panel, which opens on its activity.
export const activityLink = (
  orgId: string,
  projectId: string,
  connectionId: string,
  // One token of an agent that has several.
  tokenId?: string
) => ({
  to: v4Path("/organizations/$orgId/projects/agent-vault/$projectId/agents"),
  params: { orgId, projectId },
  search: { connectionId, ...(tokenId ? { tokenId } : {}) }
});

// Prototype: the demo's adapters name people and machine identities differently, so links resolve by name.
const ACCESS_PAGES: Record<string, { kind: "member" | "identity"; id: string }> = {
  "Saif Rahman": { kind: "member", id: "avm-saif" },
  "Maidul Islam": { kind: "member", id: "avm-maidul" },
  Akhil: { kind: "member", id: "avm-akhil" },
  "Adrian Kahali": { kind: "member", id: "avm-adrian" },
  "Scott Wilson": { kind: "member", id: "avm-scott" },
  Tony: { kind: "member", id: "avm-tony" },
  Daniel: { kind: "member", id: "avm-daniel" },
  apollo: { kind: "identity", id: "a2000000-0000-4000-8000-000000000002" },
  "nightly-evals": { kind: "identity", id: "a2000000-0000-4000-8000-000000000003" },
  "ci-release-agent": { kind: "identity", id: "a2000000-0000-4000-8000-000000000001" }
};

const stop = (event: { stopPropagation: () => void }) => event.stopPropagation();

// Where a person's or machine identity's Access control page is, for rows that link there directly.
export const accessPageLink = (orgId: string, projectId: string, name: string) => {
  const page = ACCESS_PAGES[name];
  if (!page) return undefined;
  return page.kind === "member"
    ? {
        to: v4Path("/organizations/$orgId/projects/agent-vault/$projectId/members/$membershipId"),
        params: { orgId, projectId, membershipId: page.id }
      }
    : {
        to: v4Path("/organizations/$orgId/projects/agent-vault/$projectId/identities/$identityId"),
        params: { orgId, projectId, identityId: page.id }
      };
};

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
          to: v4Path(
            "/organizations/$orgId/projects/agent-vault/$projectId/identities/$identityId"
          ),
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
  link: ReturnType<typeof connectionsLink>;
  children: ReactNode;
}) => (
  <Button variant="link" underline="hover" asChild>
    <Link {...link} onClick={stop}>
      {children}
    </Link>
  </Button>
);

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export const connectionsText = (count: number) => plural(count, "connection", "connections");

// Prototype: counts every connection in the project, access tokens and MCP apps alike.
export const useConnectionCounts = (orgId: string, projectId: string) => {
  const agents = useAgents();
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
    ...agents.map((agent) => ({ owner: agent.owner, appName: "", access: agentAccess(agent) })),
    ...apps
  ];
  return {
    byIdentity: (name: string) => all.filter((entry) => entry.owner === name).length,
    byService: (name: string) =>
      all.filter((entry) => entry.access.allServices || entry.access.services.includes(name))
        .length,
    bySkill: (name: string) =>
      all.filter((entry) => entry.access.allSkills || entry.access.skills.includes(name)).length,
    byApp: (appName: string) => apps.filter((entry) => entry.appName === appName).length
  };
};
