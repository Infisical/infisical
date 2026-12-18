import type { ReactNode } from "react";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Detail, DetailLabel, DetailValue } from "@infisical/cipher/ui/detail";
import { Icon } from "@infisical/cipher/ui/icon";
import { Inline } from "@infisical/cipher/ui/layout";
import { Link } from "@tanstack/react-router";

import { mcpAppLabel } from "@app/helpers/agentVaultMcpApps";
import { AgentVaultMemberType, AgentVaultSessionStatus } from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultSession } from "@app/hooks/api/agentVault/types";

import { v4Path } from "../../links";
import { ServiceChips, useSessionConnection } from "../resources/agent-connections";
import { actorName, appOf, sessionNamedServices } from "./sessions";

// A machine identity's code creates a token per run; a person's token is named after them here.
export const fallbackConnectionName = (session: TAgentVaultSession) =>
  session.actor.type === AgentVaultMemberType.MachineIdentity
    ? `run-${session.id.slice(-4)}`
    : `${actorName(session.actor).toLowerCase().split(" ")[0]}-agent`;

// Prototype: a session's copy of the token it ran under, falling back to a made-up one for demo sessions that
// no token in the prototype store started.
const useConnection = (session: TAgentVaultSession) => {
  const services = sessionNamedServices(session).map((service) => service.name);
  const owner = actorName(session.actor);
  return useSessionConnection(session.id, owner, {
    name: fallbackConnectionName(session),
    services: services.length ? services : ["github-api", "sentry"]
  });
};

export const SessionConnectionDetail = ({
  orgId,
  projectId,
  session
}: {
  orgId: string;
  projectId: string;
  session: TAgentVaultSession;
}) => {
  const connection = useConnection(session);
  return (
    <Detail>
      <DetailLabel>Connection</DetailLabel>
      <DetailValue>
        {/* A chip like the Services and Skills beside it, opening the connection's panel. */}
        <Inline gap={8} align="center" wrap={false}>
          <Badge tone="soft" size="md" icon="key" asChild={Boolean(connection.tokenId)}>
            {connection.tokenId ? (
              <Link
                to={v4Path("/organizations/$orgId/projects/agent-vault/$projectId/agent-connections")}
                params={{ orgId, projectId }}
                search={{ connectionId: connection.tokenId }}
              >
                {connection.name}
              </Link>
            ) : (
              connection.name
            )}
          </Badge>
          {/* A running session's token can't be revoked, so the badge is only for ended ones. */}
          {!connection.tokenId && session.status !== AgentVaultSessionStatus.Active && (
            <Badge tone="outline">Revoked</Badge>
          )}
        </Inline>
      </DetailValue>
    </Detail>
  );
};

// Opens the connection's panel on Agent connections. It sits inside clickable rows, so the click stops here.
const ConnectionLink = ({
  orgId,
  projectId,
  search,
  children
}: {
  orgId: string;
  projectId: string;
  search: { connectionId: string };
  children: ReactNode;
}) => (
  <Button variant="link" underline="hover" asChild style={{ maxWidth: "100%" }}>
    <Link
      to={v4Path("/organizations/$orgId/projects/agent-vault/$projectId/agent-connections")}
      params={{ orgId, projectId }}
      search={search}
      onClick={(event) => event.stopPropagation()}
    >
      <span className="truncate">{children}</span>
    </Link>
  </Button>
);

// The Sessions table's Connection column.
export const SessionConnectionCell = ({
  orgId,
  projectId,
  session
}: {
  orgId: string;
  projectId: string;
  session: TAgentVaultSession;
}) => {
  const connection = useConnection(session);
  const app = appOf(session);
  if (app)
    return (
      <Inline gap={8} align="center" wrap={false}>
        <Icon name="globe" />
        {/* In the demo, an MCP app's connection is its app session. */}
        <ConnectionLink orgId={orgId} projectId={projectId} search={{ connectionId: session.id }}>
          {mcpAppLabel(app)}
        </ConnectionLink>
      </Inline>
    );
  return (
    <Inline gap={8} align="center" wrap={false}>
      <Icon name="key" />
      {connection.tokenId ? (
        <ConnectionLink orgId={orgId} projectId={projectId} search={{ connectionId: connection.tokenId }}>
          {connection.name}
        </ConnectionLink>
      ) : (
        <span className="truncate">{connection.name}</span>
      )}
    </Inline>
  );
};

const minutesText = (minutes: number) => {
  if (minutes < 1) return "Under a minute";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
};

export const sessionDuration = (session: TAgentVaultSession) => {
  if (session.status === AgentVaultSessionStatus.Active) return "Running";
  const ended = session.revokedAt ?? session.expiresAt;
  if (!ended) return "Unknown";
  const minutes = Math.round(
    (new Date(ended).getTime() - new Date(session.createdAt).getTime()) / 60_000
  );
  return minutesText(Math.max(minutes, 0));
};

// What the session could reach: its copy of the token's services when the run started.
export const SessionServicesDetail = ({
  projectId,
  session
}: {
  projectId: string;
  session: TAgentVaultSession;
}) => {
  const connection = useConnection(session);
  return (
    <Detail>
      <DetailLabel>Services</DetailLabel>
      <DetailValue>
        <ServiceChips projectId={projectId} names={connection.services} />
      </DetailValue>
    </Detail>
  );
};
