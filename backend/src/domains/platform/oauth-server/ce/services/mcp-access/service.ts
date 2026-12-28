import { OrganizationActionScope } from "@app/db/schemas";
import { ActorContextMemo, TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, PermissionDeniedError } from "@app/domains/lib/errors";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import {
  OrgPermissionActions,
  OrgPermissionSubjects,
  TOrganizationSettings,
  TOrganizationsService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { TSessionService, TUserService } from "@app/domains/platform/user-accounts/ce/module";

import { AuthorizationClient } from "../../models/authorization-client";
import { OauthAuthorizationResource } from "../../models/oauth-authorization";
import { TOauthAuthorizationStore, TOauthConnectionView } from "../dependencies";
import { mcpTurnedOffFor } from "../helpers/mcp-access";

// `id` is the session's.
export type TMcpConnection = {
  id: string;
  // Null for a session no OAuth client label names.
  clientId: string | null;
  clientName: string;
  scopes: string[];
  createdAt: Date;
  lastUsedAt: Date;
  isOrgMember: boolean;
  user: { id: string; email: string | null; username: string; firstName: string | null; lastName: string | null };
};

export type TListMcpConnectionsInput = {
  actor: TActorContext;
  offset: number;
  limit: number;
  search?: string;
};

// Who may reach the MCP endpoint: the org's switch, and the connections its members made.
export type TMcpAccessService = {
  // Checked on every MCP tool call, because turning MCP access off keeps existing connections.
  assertOrgMcpAccess(actor: TActorContext): Promise<void>;
  // Needs permission to edit org settings, since it shows every member's clients and access levels.
  listMcpConnections(input: TListMcpConnectionsInput): Promise<{ connections: TMcpConnection[]; totalCount: number }>;
  // Deletes the connection's session, so the client's next tool call and refresh fail.
  revokeMcpConnection(input: { actor: TActorContext; connectionId: string }): Promise<TMcpConnection>;
};

// `isOrgMember` is listed either way: a removed member's tokens stop working, but their sessions survive and work again
// if they are added back, so an admin has to be able to see and revoke them.
const toMcpConnection = (
  { sessionUserAgent, scopes, userId, email, username, firstName, lastName, ...connection }: TOauthConnectionView,
  isOrgMember: boolean
): TMcpConnection => ({
  ...connection,
  clientId: AuthorizationClient.clientIdFromSessionUserAgent(sessionUserAgent),
  scopes: scopes ?? [],
  isOrgMember,
  user: { id: userId, email, username, firstName, lastName }
});

export class McpAccessService implements TMcpAccessService {
  constructor(
    private readonly oauthAuthorizationStore: TOauthAuthorizationStore,
    private readonly organizationsService: TOrganizationsService,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly membershipService: TMembershipService,
    private readonly userService: TUserService,
    private readonly sessionService: TSessionService,
    private readonly mcpAccessMemo: ActorContextMemo<TOrganizationSettings | null>
  ) {}

  async assertOrgMcpAccess(actor: TActorContext): Promise<void> {
    const orgId = actor.org.id;
    const org = await this.mcpAccessMemo.getOrCompute(actor, `mcp-access:${orgId}`, () =>
      this.organizationsService.findOrganizationSettings(orgId)
    );
    if (!org) throw new EntityNotFoundError({ message: `Organization with ID '${orgId}' not found` });
    if (!org.mcpEnabled) throw new PermissionDeniedError({ message: mcpTurnedOffFor(org.name) });
  }

  async listMcpConnections({
    actor,
    offset,
    limit,
    search
  }: TListMcpConnectionsInput): Promise<{ connections: TMcpConnection[]; totalCount: number }> {
    await this.assertMcpConnectionPermission(actor);

    // From the primary: an admin reloads this list right after revoking a connection, and a replica that hasn't caught
    // up would show the revoked one again.
    const { authorizations, totalCount } = await this.oauthAuthorizationStore.findByOrg(
      { orgId: actor.org.id, resource: OauthAuthorizationResource.Mcp, search, offset, limit },
      { readFrom: ReadFrom.Primary }
    );
    const members = await this.membershipService.findUsersWithActiveOrgMembership(
      { orgId: actor.org.id, userIds: [...new Set(authorizations.map(({ userId }) => userId))] },
      { readFrom: ReadFrom.Primary }
    );

    return {
      connections: authorizations.map((authorization) =>
        toMcpConnection(authorization, members.has(authorization.userId))
      ),
      totalCount
    };
  }

  async revokeMcpConnection({
    actor,
    connectionId
  }: {
    actor: TActorContext;
    connectionId: string;
  }): Promise<TMcpConnection> {
    await this.assertMcpConnectionPermission(actor);

    const connection = await this.findMcpConnection(actor.org.id, connectionId);
    // Deleting the session revokes the connection, and its row goes with it. Missing and revoked a moment ago look the
    // same, so a repeated revoke is a 404 rather than a second audit entry.
    if (!connection || !(await this.sessionService.revokeSession({ id: connection.id, userId: connection.user.id }))) {
      throw new EntityNotFoundError({ message: `MCP connection with ID '${connectionId}' not found` });
    }

    return connection;
  }

  // From the primary, so a connection made a moment ago can be revoked.
  private async findMcpConnection(orgId: string, sessionId: string): Promise<TMcpConnection | null> {
    const authorization = await this.oauthAuthorizationStore.findOneInOrg(
      { orgId, sessionId, resource: OauthAuthorizationResource.Mcp },
      { readFrom: ReadFrom.Primary }
    );
    const session = authorization
      ? await this.sessionService.findSessionById(sessionId, { readFrom: ReadFrom.Primary })
      : null;
    if (!authorization || !session) return null;
    const [user, members] = await Promise.all([
      this.userService.findUser(session.userId, { readFrom: ReadFrom.Primary }),
      this.membershipService.findUsersWithActiveOrgMembership(
        { orgId, userIds: [session.userId] },
        { readFrom: ReadFrom.Primary }
      )
    ]);
    if (!user) return null;
    return toMcpConnection(
      {
        id: session.id,
        clientName: authorization.clientName,
        scopes: authorization.scopes,
        sessionUserAgent: session.userAgent,
        createdAt: session.createdAt,
        lastUsedAt: session.lastUsed,
        userId: user.id,
        email: user.email,
        username: user.username,
        firstName: user.firstName,
        lastName: user.lastName
      },
      members.has(user.id)
    );
  }

  private async assertMcpConnectionPermission(actor: TActorContext): Promise<void> {
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action: OrgPermissionActions.Edit, subject: OrgPermissionSubjects.Settings });
  }
}
