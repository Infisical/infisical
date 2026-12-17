import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { AuthenticationRefusedError, EntityNotFoundError } from "@app/domains/lib/errors";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import {
  OrgPermissionKmipServerActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  ResourceAuthMethodType,
  ResourceType,
  TAuthMethodView,
  TResourceAuthMethodService,
  TResourceLoginService,
  TResourceTokenService,
  TSettableAuthMethod
} from "@app/domains/platform/resource-auth/ce/module";

import { TKmipServerDALFactory } from "./kmip-server-dal";

type TPermissionIntent = "list" | "edit" | "issue" | "revoke";

const KMIP_SERVER_PERMISSION: Record<TPermissionIntent, OrgPermissionKmipServerActions> = {
  list: OrgPermissionKmipServerActions.ListKmipServers,
  edit: OrgPermissionKmipServerActions.EditKmipServers,
  issue: OrgPermissionKmipServerActions.EditKmipServers,
  revoke: OrgPermissionKmipServerActions.RevokeKmipServerAccess
};

export type TKmipAuthMethodInput =
  | { method: ResourceAuthMethodType.Aws; allowedPrincipalArns: string; allowedAccountIds: string }
  | { method: ResourceAuthMethodType.Token };

const kmipResource = (id: string) => ({ type: ResourceType.Kmip, id });

const INVALID_CREDENTIALS = "Invalid kmip server credentials";

export type TKmipServerAuthServiceFactory = ReturnType<typeof kmipServerAuthServiceFactory>;

// The owner side of Resource Auth for KMIP servers: authorizes the caller, loads the server, asks Resource Auth to
// verify the credential, bumps the server's own tokenVersion and asks Resource Auth to sign.
export const kmipServerAuthServiceFactory = ({
  kmipServerDAL,
  orgPermissionService,
  resourceAuthMethodService,
  resourceLoginService,
  resourceTokenService
}: {
  kmipServerDAL: Pick<TKmipServerDALFactory, "findById" | "updateById" | "transaction">;
  orgPermissionService: TOrgPermissionService;
  resourceAuthMethodService: TResourceAuthMethodService;
  resourceLoginService: TResourceLoginService;
  resourceTokenService: TResourceTokenService;
}) => {
  const $checkPermission = async (actor: TActorContext, intent: TPermissionIntent) => {
    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: KMIP_SERVER_PERMISSION[intent], subject: OrgPermissionSubjects.KmipServer });
  };

  const $loadInActorOrg = async (kmipServerId: string, actor: TActorContext) => {
    const kmipServer = await kmipServerDAL.findById(kmipServerId);
    if (!kmipServer || kmipServer.orgId !== actor.org.id) {
      throw new EntityNotFoundError({ message: `KMIP server ${kmipServerId} not found` });
    }
    return kmipServer;
  };

  const $requireView = (view: TAuthMethodView | null) => {
    if (!view) throw new EntityNotFoundError({ message: "KMIP server has no auth method configured" });
    return view;
  };

  // No permission check: the caller just created the server. Reads the primary, where the bind just committed.
  const getViewAfterCreate = async ({ kmipServerId, orgId }: { kmipServerId: string; orgId: string }) =>
    $requireView(
      await resourceAuthMethodService.getView({
        resource: kmipResource(kmipServerId),
        orgId,
        legacyIdentityId: null,
        readFrom: ReadFrom.Primary
      })
    );

  const getAuthMethodView = async ({ kmipServerId, actor }: { kmipServerId: string; actor: TActorContext }) => {
    await $checkPermission(actor, "list");
    await $loadInActorOrg(kmipServerId, actor);
    return $requireView(
      await resourceAuthMethodService.getView({
        resource: kmipResource(kmipServerId),
        orgId: actor.org.id,
        legacyIdentityId: null
      })
    );
  };

  const setAuthMethod = async ({
    kmipServerId,
    authMethod,
    actor
  }: {
    kmipServerId: string;
    authMethod: TKmipAuthMethodInput;
    actor: TActorContext;
  }) => {
    await $checkPermission(actor, "edit");
    await $loadInActorOrg(kmipServerId, actor);
    return resourceAuthMethodService.setMethod({
      resource: kmipResource(kmipServerId),
      orgId: actor.org.id,
      legacyIdentityId: null,
      authMethod
    });
  };

  // No permission check: the caller already loaded the server for the actor.
  const canRevoke = async (kmipServer: { id: string; tokenVersion: number }) =>
    resourceAuthMethodService.canRevoke({
      resource: kmipResource(kmipServer.id),
      tokenVersion: kmipServer.tokenVersion,
      legacyIdentityId: null
    });

  // Does not bump tokenVersion: a running server keeps working until it logs in with the new token.
  const mintEnrollmentToken = async ({ kmipServerId, actor }: { kmipServerId: string; actor: TActorContext }) => {
    await $checkPermission(actor, "issue");
    const kmipServer = await $loadInActorOrg(kmipServerId, actor);
    const minted = await resourceTokenService.mintEnrollmentToken({
      resource: kmipResource(kmipServerId),
      orgId: actor.org.id
    });
    return { ...minted, resourceName: kmipServer.name };
  };

  const revokeAccess = async ({ kmipServerId, actor }: { kmipServerId: string; actor: TActorContext }) => {
    await $checkPermission(actor, "revoke");
    const kmipServer = await $loadInActorOrg(kmipServerId, actor);
    const resource = kmipResource(kmipServerId);
    const method = await resourceAuthMethodService.findMethod(resource);
    if (!method) throw new EntityNotFoundError({ message: "KMIP server has no auth method configured" });

    await kmipServerDAL.transaction(async (tx) => {
      await resourceAuthMethodService.within(sealKnexTransaction(tx)).dropPendingTokens(resource);
      await kmipServerDAL.updateById(kmipServerId, { $incr: { tokenVersion: 1 } }, tx);
    });

    // A KMIP server is never identity-bound, so its method is always a settable one; the audit log takes its string.
    return { resourceName: kmipServer.name, orgId: actor.org.id, method: method as `${TSettableAuthMethod}` };
  };

  const $issue = async (kmipServerId: string, orgId: string) => {
    const refreshed = await kmipServerDAL.updateById(kmipServerId, { $incr: { tokenVersion: 1 } });
    if (!refreshed) throw new AuthenticationRefusedError({ message: INVALID_CREDENTIALS });
    return resourceTokenService.issueAccessToken({
      resource: kmipResource(kmipServerId),
      orgId,
      tokenVersion: refreshed.tokenVersion
    });
  };

  // A refused credential throws Resource Auth's AuthenticationRefusedError; its details carry the reason code, the
  // server and the org for the login-failed audit log.
  const loginWithAws = async ({
    kmipServerId,
    iamHttpRequestMethod,
    iamRequestBody,
    iamRequestHeaders
  }: {
    kmipServerId: string;
    iamHttpRequestMethod: string;
    iamRequestBody: string;
    iamRequestHeaders: string;
  }) => {
    const kmipServer = await kmipServerDAL.findById(kmipServerId);
    if (!kmipServer) throw new AuthenticationRefusedError({ message: INVALID_CREDENTIALS });

    const verified = await resourceLoginService.verifyAws({
      resource: kmipResource(kmipServerId),
      orgId: kmipServer.orgId,
      resourceName: kmipServer.name,
      iamHttpRequestMethod,
      iamRequestBody,
      iamRequestHeaders
    });
    return {
      accessToken: await $issue(kmipServerId, kmipServer.orgId),
      resourceId: kmipServerId,
      resourceName: kmipServer.name,
      orgId: kmipServer.orgId,
      ...verified
    };
  };

  // The token is consumed in the same transaction as the version bump, so a token can never be spent without the
  // bump that invalidates the access token it replaces.
  const loginWithToken = async ({ token }: { token: string }) => {
    const { resource, enrollmentTokenId } = await resourceLoginService.verifyEnrollmentToken({
      token,
      expectedResourceType: ResourceType.Kmip
    });

    const refreshed = await kmipServerDAL.transaction(async (tx) => {
      await resourceAuthMethodService.within(sealKnexTransaction(tx)).consumeEnrollmentToken(enrollmentTokenId);
      const updated = await kmipServerDAL.updateById(resource.id, { $incr: { tokenVersion: 1 } }, tx);
      if (!updated) throw new EntityNotFoundError({ message: `KMIP server ${resource.id} not found` });
      return updated;
    });

    return {
      accessToken: resourceTokenService.issueAccessToken({
        resource: kmipResource(resource.id),
        orgId: refreshed.orgId,
        tokenVersion: refreshed.tokenVersion
      }),
      resourceId: resource.id,
      resourceName: refreshed.name,
      orgId: refreshed.orgId,
      enrollmentTokenId
    };
  };

  return {
    getViewAfterCreate,
    getAuthMethodView,
    setAuthMethod,
    canRevoke,
    mintEnrollmentToken,
    revokeAccess,
    loginWithAws,
    loginWithToken
  };
};
