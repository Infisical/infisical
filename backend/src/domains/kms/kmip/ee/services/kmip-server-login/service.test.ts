import { randomUUID } from "node:crypto";

import {
  AuthenticationRefusedError,
  EntityNotFoundError,
  PermissionDeniedError,
  RuleViolationError
} from "@app/domains/lib/errors";
import { ActorPermission } from "@app/domains/platform/access-control/ce/module";
import { OrgPermissionKmipServerActions, OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { FakeOrgPermissionService } from "@app/domains/platform/organizations/ce/testing/fake-org-permission-service";
import { ResourceAuthMethodType, ResourceType } from "@app/domains/platform/resource-auth/ce/module";
import { FakeResourceAuthMethodService } from "@app/domains/platform/resource-auth/ce/testing/fake-resource-auth-method-service";
import { FakeResourceAuthState } from "@app/domains/platform/resource-auth/ce/testing/fake-resource-auth-state";
import { FakeResourceLoginService } from "@app/domains/platform/resource-auth/ce/testing/fake-resource-login-service";
import { FakeResourceTokenService } from "@app/domains/platform/resource-auth/ce/testing/fake-resource-token-service";

import { KmipServer } from "../../models/kmip-server";
import { buildInMemoryKmipStores } from "../../testing/in-memory-kmip-stores";
import { KmipServerLoginService } from "./service";

const ALL_ACTIONS = Object.values(OrgPermissionKmipServerActions);

const INVALID_CREDENTIALS = new AuthenticationRefusedError({ message: "Invalid kmip server credentials" });

const AWS_CONFIG = { allowedPrincipalArns: "arn:aws:iam::1:role/r", allowedAccountIds: "1" };

const signedRequest = { iamHttpRequestMethod: "POST", iamRequestBody: "", iamRequestHeaders: "" };

const setup = ({ actions = ALL_ACTIONS }: { actions?: OrgPermissionKmipServerActions[] } = {}) => {
  const memory = buildInMemoryKmipStores();
  const orgPermissionService = new FakeOrgPermissionService();
  orgPermissionService.getOrgPermission = async () =>
    ActorPermission.of({
      rules: actions.length ? [{ action: actions, subject: OrgPermissionSubjects.KmipServer }] : [],
      usesNewPrivilegeSystem: true
    }) as never;
  const state = new FakeResourceAuthState();
  const resourceAuthMethodService = new FakeResourceAuthMethodService(state);
  const resourceLoginService = new FakeResourceLoginService(state);
  const resourceTokenService = new FakeResourceTokenService(state);
  const service = new KmipServerLoginService(
    memory.transactionRunner,
    memory.kmipServerStore,
    orgPermissionService,
    resourceAuthMethodService,
    resourceLoginService,
    resourceTokenService
  );
  const org = actorOrg();
  const actor = actorContext({ principal: userPrincipal(), org });
  const addServer = async ({
    orgId = org.id,
    method = ResourceAuthMethodType.Token
  }: { orgId?: string; method?: ResourceAuthMethodType.Aws | ResourceAuthMethodType.Token } = {}) => {
    const kmipServer = KmipServer.create({ orgId, name: "kmip", hostnamesOrIps: "localhost" });
    await memory.kmipServerStore.insert(kmipServer);
    const resource = { type: ResourceType.Kmip, id: kmipServer.id };
    await resourceAuthMethodService.seed({
      resource,
      authMethod: method === ResourceAuthMethodType.Aws ? { method, config: AWS_CONFIG } : { method }
    });
    return { kmipServer, kmipServerId: kmipServer.id, resource };
  };
  const tokenVersionOf = async (id: string) => (await memory.kmipServerStore.findById(id))?.tokenVersion;
  return {
    ...memory,
    service,
    resourceAuthMethodService,
    resourceLoginService,
    resourceTokenService,
    org,
    actor,
    addServer,
    tokenVersionOf
  };
};

const notFound = (id: string) => new EntityNotFoundError({ message: `KMIP server ${id} not found` });

describe("KmipServerLoginService.loginWithAws", () => {
  test("should bump the token version and sign an access token for it", async () => {
    // Setup
    const { service, resourceLoginService, transactionRunner, addServer, tokenVersionOf, org } = setup();
    const { kmipServerId, resource } = await addServer({ method: ResourceAuthMethodType.Aws });
    const verified = { configId: "cfg", principalArn: "arn:aws:iam::1:role/r", accountId: "1" };
    resourceLoginService.succeedAws(resource, verified);
    const run = vi.spyOn(transactionRunner, "run");

    // Action
    const result = await service.loginWithAws({ kmipServerId, ...signedRequest });

    // Assert
    expect(result).toEqual({
      accessToken: `access:${ResourceType.Kmip}:${kmipServerId}:1`,
      kmipServerId,
      kmipServerName: "kmip",
      orgId: org.id,
      ...verified
    });
    expect(await tokenVersionOf(kmipServerId)).toBe(1);
    expect(run).not.toHaveBeenCalled();
  });

  test("should answer an unknown server as invalid credentials, without details to audit", async () => {
    // Setup
    const { service, resourceLoginService } = setup();
    const verify = vi.spyOn(resourceLoginService, "verifyAws");

    // Action
    const error = await service
      .loginWithAws({ kmipServerId: randomUUID(), ...signedRequest })
      .catch((err: unknown) => err as AuthenticationRefusedError);

    // Assert
    expect(error).toEqual(INVALID_CREDENTIALS);
    expect((error as AuthenticationRefusedError).details).toBeUndefined();
    expect(verify).not.toHaveBeenCalled();
  });

  test("should let a refusal through with its details and keep the token version", async () => {
    // Setup
    const { service, resourceLoginService, resourceTokenService, addServer, tokenVersionOf } = setup();
    const { kmipServerId, resource } = await addServer();
    const refusal = new AuthenticationRefusedError({
      message: "This KMIP server is not configured for AWS authentication",
      details: { reasonCode: "method_mismatch", resourceId: kmipServerId }
    });
    resourceLoginService.refuse(resource, ResourceAuthMethodType.Aws, refusal);

    // Action
    const result = service.loginWithAws({ kmipServerId, ...signedRequest });

    // Assert
    await expect(result).rejects.toBe(refusal);
    expect(await tokenVersionOf(kmipServerId)).toBe(0);
    expect(resourceTokenService.issued).toHaveLength(0);
  });

  test("should answer a server deleted during the login as invalid credentials", async () => {
    // Setup
    const { service, resourceLoginService, resourceTokenService, kmipServerStore, addServer } = setup();
    const { kmipServerId } = await addServer();
    resourceLoginService.verifyAws = async () => {
      await kmipServerStore.delete(kmipServerId);
      return { configId: "cfg", principalArn: "arn", accountId: "1" };
    };

    // Action
    const result = service.loginWithAws({ kmipServerId, ...signedRequest });

    // Assert
    await expect(result).rejects.toThrow(INVALID_CREDENTIALS);
    expect(resourceTokenService.issued).toHaveLength(0);
  });
});

describe("KmipServerLoginService.loginWithToken", () => {
  test("should spend the token, bump the token version and sign an access token for it", async () => {
    // Setup
    const { service, actor, addServer, tokenVersionOf, org } = setup();
    const { kmipServerId } = await addServer();
    const minted = await service.mintEnrollmentToken({ actor, kmipServerId });

    // Action
    const result = await service.loginWithToken({ token: minted.token });

    // Assert
    expect(result).toEqual({
      accessToken: `access:${ResourceType.Kmip}:${kmipServerId}:1`,
      kmipServerId,
      kmipServerName: "kmip",
      orgId: org.id,
      enrollmentTokenId: minted.id
    });
    expect(await tokenVersionOf(kmipServerId)).toBe(1);
  });

  test("should refuse a token that was already used and keep the token version", async () => {
    // Setup
    const { service, actor, addServer, tokenVersionOf } = setup();
    const { kmipServerId } = await addServer();
    const { token } = await service.mintEnrollmentToken({ actor, kmipServerId });
    await service.loginWithToken({ token });

    // Action
    const result = service.loginWithToken({ token });

    // Assert
    await expect(result).rejects.toThrow(RuleViolationError);
    expect(await tokenVersionOf(kmipServerId)).toBe(1);
  });

  test("should refuse another resource's token", async () => {
    // Setup
    const { service, resourceAuthMethodService, resourceTokenService } = setup();
    const gateway = { type: ResourceType.Gateway, id: randomUUID() };
    await resourceAuthMethodService.seed({ resource: gateway, authMethod: { method: ResourceAuthMethodType.Token } });
    const { token } = await resourceTokenService.mintEnrollmentToken({ resource: gateway, orgId: randomUUID() });

    // Action
    const result = service.loginWithToken({ token });

    // Assert
    await expect(result).rejects.toThrow("Enrollment token belongs to a gateway, not a kmip");
    expect(resourceTokenService.issued).toHaveLength(0);
  });

  test("should answer a server that is gone as not found", async () => {
    // Setup
    const { service, kmipServerStore, resourceTokenService, actor, addServer } = setup();
    const { kmipServerId } = await addServer();
    const { token } = await service.mintEnrollmentToken({ actor, kmipServerId });
    await kmipServerStore.delete(kmipServerId);

    // Action
    const result = service.loginWithToken({ token });

    // Assert
    await expect(result).rejects.toThrow(notFound(kmipServerId));
    expect(resourceTokenService.issued).toHaveLength(0);
  });
});

describe("KmipServerLoginService.mintEnrollmentToken", () => {
  test("should mint without bumping the token version", async () => {
    // Setup
    const { service, actor, addServer, tokenVersionOf } = setup();
    const { kmipServerId } = await addServer();

    // Action
    const minted = await service.mintEnrollmentToken({ actor, kmipServerId });

    // Assert
    expect(minted).toEqual({
      id: expect.any(String) as string,
      token: expect.any(String) as string,
      expiresAt: expect.any(Date) as Date,
      kmipServerName: "kmip"
    });
    expect(await tokenVersionOf(kmipServerId)).toBe(0);
  });

  test("should refuse without the edit permission before looking the server up", async () => {
    // Setup
    const { service, actor } = setup({ actions: [OrgPermissionKmipServerActions.ListKmipServers] });

    // Action
    const result = service.mintEnrollmentToken({ actor, kmipServerId: randomUUID() });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });

  test("should refuse another org's server and mint nothing", async () => {
    // Setup
    const { service, resourceTokenService, actor, addServer } = setup();
    const { kmipServerId } = await addServer({ orgId: randomUUID() });
    const mint = vi.spyOn(resourceTokenService, "mintEnrollmentToken");

    // Action
    const result = service.mintEnrollmentToken({ actor, kmipServerId });

    // Assert
    await expect(result).rejects.toThrow(notFound(kmipServerId));
    expect(mint).not.toHaveBeenCalled();
  });
});

describe("KmipServerLoginService.revokeAccess", () => {
  test("should drop the pending token and bump the token version", async () => {
    // Setup
    const { service, actor, addServer, tokenVersionOf } = setup();
    const { kmipServerId } = await addServer();
    const { token } = await service.mintEnrollmentToken({ actor, kmipServerId });

    // Action
    const revoked = await service.revokeAccess({ actor, kmipServerId });

    // Assert
    expect(revoked).toEqual({ kmipServerName: "kmip", method: "token" });
    expect(await tokenVersionOf(kmipServerId)).toBe(1);
    await expect(service.loginWithToken({ token })).rejects.toThrow("Invalid enrollment token");
  });

  test("should refuse without the revoke permission and keep the token version", async () => {
    // Setup
    const { service, actor, addServer, tokenVersionOf } = setup({
      actions: ALL_ACTIONS.filter((action) => action !== OrgPermissionKmipServerActions.RevokeKmipServerAccess)
    });
    const { kmipServerId } = await addServer();

    // Action
    const result = service.revokeAccess({ actor, kmipServerId });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
    expect(await tokenVersionOf(kmipServerId)).toBe(0);
  });

  test("should refuse another org's server and keep its token version", async () => {
    // Setup
    const { service, actor, addServer, tokenVersionOf } = setup();
    const { kmipServerId } = await addServer({ orgId: randomUUID() });

    // Action
    const result = service.revokeAccess({ actor, kmipServerId });

    // Assert
    await expect(result).rejects.toThrow(notFound(kmipServerId));
    expect(await tokenVersionOf(kmipServerId)).toBe(0);
  });

  test("should refuse a server with no auth method and keep its token version", async () => {
    // Setup
    const { service, kmipServerStore, actor, org, tokenVersionOf } = setup();
    const kmipServer = KmipServer.create({ orgId: org.id, name: "bare", hostnamesOrIps: "" });
    await kmipServerStore.insert(kmipServer);

    // Action
    const result = service.revokeAccess({ actor, kmipServerId: kmipServer.id });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: "KMIP server has no auth method configured" })
    );
    expect(await tokenVersionOf(kmipServer.id)).toBe(0);
  });
});

describe("KmipServerLoginService.setAuthMethod", () => {
  const awsMethod = { method: ResourceAuthMethodType.Aws as const, ...AWS_CONFIG };

  test("should switch the method without bumping the token version", async () => {
    // Setup
    const { service, actor, addServer, tokenVersionOf } = setup();
    const { kmipServer, kmipServerId } = await addServer();

    // Action
    const result = await service.setAuthMethod({ actor, kmipServerId, authMethod: awsMethod });

    // Assert
    expect(result.kmipServer).toEqual(kmipServer.toJSON());
    expect(result.authMethod).toMatchObject({ method: ResourceAuthMethodType.Aws, config: AWS_CONFIG });
    expect(await tokenVersionOf(kmipServerId)).toBe(0);
  });

  test("should answer an unknown server as not found before checking the permission", async () => {
    // Setup
    const { service, actor } = setup({ actions: [] });
    const kmipServerId = randomUUID();

    // Action
    const result = service.setAuthMethod({ actor, kmipServerId, authMethod: awsMethod });

    // Assert
    await expect(result).rejects.toThrow(notFound(kmipServerId));
  });

  test("should refuse without the edit permission and keep the method", async () => {
    // Setup
    const { service, resourceAuthMethodService, actor, addServer } = setup({
      actions: [OrgPermissionKmipServerActions.ListKmipServers]
    });
    const { kmipServerId, resource } = await addServer();

    // Action
    const result = service.setAuthMethod({ actor, kmipServerId, authMethod: awsMethod });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
    expect(await resourceAuthMethodService.findMethod(resource)).toBe(ResourceAuthMethodType.Token);
  });
});

describe("KmipServerLoginService.canRevoke", () => {
  test("should be true only with a pending token or a token version to invalidate", async () => {
    // Setup
    const { service, actor, addServer } = setup();
    const { kmipServerId: id } = await addServer();

    // Action
    const fresh = await service.canRevoke({ id, tokenVersion: 0 });
    const loggedIn = await service.canRevoke({ id, tokenVersion: 1 });
    await service.mintEnrollmentToken({ actor, kmipServerId: id });
    const pending = await service.canRevoke({ id, tokenVersion: 0 });

    // Assert
    expect({ fresh, loggedIn, pending }).toEqual({ fresh: false, loggedIn: true, pending: true });
  });
});
