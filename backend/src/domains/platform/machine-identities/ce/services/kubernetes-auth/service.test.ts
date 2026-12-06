import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { IdentityAuthMethod } from "@app/db/schemas";
import {
  AuthenticationRefusedError,
  EntityNotFoundError,
  PermissionDeniedError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import {
  GatewayHttpProxyActions,
  GatewayProxyProtocol,
  getMissingGatewayMessage,
  getRetiredGatewayMessage
} from "@app/domains/platform/gateway/ce/module";
import { FakeGatewayAttachService } from "@app/domains/platform/gateway/ce/testing/fake-gateway-attach-service";
import { FakeGatewayConnectionService } from "@app/domains/platform/gateway/ce/testing/fake-gateway-connection-service";
import { FakeGatewayReadService } from "@app/domains/platform/gateway/ce/testing/fake-gateway-read-service";
import { FakeGatewayRoutingService } from "@app/domains/platform/gateway/ce/testing/fake-gateway-routing-service";
import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { crypto } from "@app/lib/crypto/cryptography";

import { OutboundUrlGuard } from "../../clients/outbound/url-guard";
import { AccessTokenPolicy } from "../../models/access-token-policy";
import { Identity } from "../../models/identity";
import { IdentityAuthMethodChange } from "../../models/identity-events";
import { KubernetesAuth, KubernetesTokenReviewMode, TKubernetesAuthSettings } from "../../models/kubernetes-auth";
import { FakeAuthMethodAdminService } from "../../testing/fake-auth-method-admin-service";
import { FakeAuthTemplateLinks } from "../../testing/fake-auth-template-links";
import { FakeIdentityLoginService } from "../../testing/fake-identity-login-service";
import { authenticatedReview, FakeKubernetesClient } from "../../testing/fake-outbound-clients";
import { buildActor, ORG_ID } from "../../testing/identity-services-fixture";
import { AuthTemplateMethod } from "../dependencies";
import { KubernetesAuthService } from "./service";

// The template checks run the real outbound address guard, which reads these.
vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => ({ isDevelopmentMode: false, ALLOW_INTERNAL_IP_CONNECTIONS: false })
}));

vi.mock("@app/lib/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/logger")>()),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const PRIVATE_HOST = "https://10.0.0.1";
// A literal IP keeps the guard from resolving DNS.
const PUBLIC_HOST = "https://8.8.8.8";
const STORED_HOST = "https://k8s.example.com:6443";
const SERVICE_ACCOUNT_JWT = "service-account-jwt";

const POLICY_INPUT = {
  accessTokenTTL: 7200,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenTrustedIps: [{ ipAddress: "0.0.0.0/0" }]
};

type TAttached = Partial<TKubernetesAuthSettings> & {
  reviewerJwt?: string;
  caCert?: string;
  retiredGatewayId?: string;
};

const build = async ({
  attached,
  canAttachGateways = true,
  plan = { gateway: true, gatewayPool: true }
}: {
  attached?: TAttached;
  canAttachGateways?: boolean;
  plan?: { gateway: boolean; gatewayPool: boolean };
} = {}) => {
  const admin = new FakeAuthMethodAdminService();
  const loginService = new FakeIdentityLoginService(admin.stores.identityStore, admin.accessTokenService);
  const kms = new FakeKmsCore();
  const kubernetesClient = new FakeKubernetesClient();
  const templateLinks = new FakeAuthTemplateLinks();
  const gatewayConnection = new FakeGatewayConnectionService();
  const gatewayRead = new FakeGatewayReadService();
  const gatewayRouting = new FakeGatewayRoutingService();
  const gatewayAttach = new FakeGatewayAttachService();
  const service = new KubernetesAuthService({
    kubernetesAuthStore: admin.stores.kubernetesAuthStore,
    kubernetesClient,
    outboundUrlGuard: new OutboundUrlGuard(),
    authTemplateLinks: templateLinks,
    kmsDataKeyService: kms.kmsDataKeyService,
    licenseService: new FakeLicenseService().setPlan(ORG_ID, plan),
    orgPermissionService: {
      getOrgPermission: vi
        .fn()
        .mockResolvedValue(
          Permission.fromRules({ rules: canAttachGateways ? [{ action: "manage", subject: "all" }] : [] })
        )
    },
    gatewayConnectionService: gatewayConnection,
    gatewayReadService: gatewayRead,
    gatewayRoutingService: gatewayRouting,
    gatewayAttachService: gatewayAttach,
    identityLoginService: loginService,
    authMethodAdminService: admin,
    config: { isCloud: false }
  });

  const identity = Identity.create({ name: "k8s-identity", orgId: ORG_ID });
  await admin.stores.identityStore.insert(identity);
  loginService.seedOrg({ id: ORG_ID, name: "org", slug: "org", rootOrgId: null, parentOrgId: null });
  const { encryptor } = await kms.kmsDataKeyService.createCipherPairWithDataKey({
    type: KmsDataKey.Organization,
    orgId: ORG_ID
  });
  const encrypt = (value: string) => encryptor({ plainText: Buffer.from(value) }).cipherTextBlob;

  if (attached) {
    const { reviewerJwt, caCert, retiredGatewayId, ...settings } = attached;
    const policy = AccessTokenPolicy.create({ ...POLICY_INPUT, accessTokenPeriod: 0, accessTokenTrustedIps: [] });
    const kubernetesAuth = KubernetesAuth.create({
      identityId: identity.id,
      policy,
      kubernetesHost: STORED_HOST,
      tokenReviewMode: KubernetesTokenReviewMode.Api,
      allowedNamespaces: "",
      allowedNames: "",
      allowedAudience: "",
      gatewayV2Id: null,
      gatewayPoolId: null,
      templateId: null,
      isTokenReviewerJwtTemplateSourced: false,
      verifyTlsCertificate: Boolean(caCert),
      encryptedKubernetesTokenReviewerJwt: reviewerJwt ? encrypt(reviewerJwt) : null,
      encryptedKubernetesCaCertificate: caCert ? encrypt(caCert) : null,
      ...settings
    });
    if (retiredGatewayId) kubernetesAuth.update({ gatewayId: retiredGatewayId }, policy);
    await admin.stores.kubernetesAuthStore.insert(kubernetesAuth);
  }
  admin.seedManaged({
    identity,
    orgId: ORG_ID,
    authMethods: attached ? [IdentityAuthMethod.KUBERNETES_AUTH] : []
  });

  const seedTemplate = (fields: Record<string, unknown>, columns: { gatewayV2Id?: string | null } = {}) =>
    templateLinks.seed({ name: "auth-template", authMethod: AuthTemplateMethod.Kubernetes, fields, ...columns });

  return {
    service,
    admin,
    loginService,
    kubernetesClient,
    templateLinks,
    gatewayConnection,
    gatewayRead,
    gatewayRouting,
    identity,
    seedTemplate
  };
};

const API_TEMPLATE = {
  kubernetesHost: PUBLIC_HOST,
  tokenReviewMode: KubernetesTokenReviewMode.Api,
  tokenReviewerJwt: "reviewer-jwt",
  allowedAudience: ""
};
const DEGRADED_GATEWAY_TEMPLATE = { tokenReviewMode: KubernetesTokenReviewMode.Gateway, allowedAudience: "" };

const attachInput = (identityId: string, input: Record<string, unknown> = {}) => ({
  actor: buildActor(),
  identityId,
  allowedNames: "",
  allowedNamespaces: "",
  ...POLICY_INPUT,
  ...input
});

beforeAll(async () => {
  await crypto.initialize(async () => null);
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("KubernetesAuthService.login", () => {
  test("should review the token straight with the stored reviewer JWT and issue a token", async () => {
    // Setup
    const { service, admin, loginService, kubernetesClient, identity } = await build({
      attached: { reviewerJwt: "reviewer-jwt" }
    });

    // Action
    const result = await service.login({ identityId: identity.id, jwt: SERVICE_ACCOUNT_JWT, client: {} });

    // Assert
    expect(result.kubernetesAuth.identityId).toBe(identity.id);
    expect(admin.accessTokenService.issued).toHaveLength(1);
    expect(kubernetesClient.reviews).toEqual([
      expect.objectContaining({
        host: STORED_HOST,
        kubernetesHost: STORED_HOST,
        tokenReviewerJwt: "reviewer-jwt",
        serviceAccountJwt: SERVICE_ACCOUNT_JWT,
        isThroughGateway: false
      })
    ]);
    expect(loginService.logins[0].verified.identityAuth).toEqual({
      kubernetes: { namespace: "default", name: "api" }
    });
  });

  test("should review the token with itself when no reviewer JWT is stored", async () => {
    // Setup
    const { service, kubernetesClient, identity } = await build({ attached: {} });

    // Action
    await service.login({ identityId: identity.id, jwt: SERVICE_ACCOUNT_JWT, client: {} });

    // Assert
    expect(kubernetesClient.reviews[0].tokenReviewerJwt).toBe(SERVICE_ACCOUNT_JWT);
  });

  test("should review through the gateway's own service account in gateway mode", async () => {
    // Setup
    const { service, kubernetesClient, gatewayConnection, identity } = await build({
      attached: { tokenReviewMode: KubernetesTokenReviewMode.Gateway, kubernetesHost: null, gatewayV2Id: "gateway-1" }
    });

    // Action
    await service.login({ identityId: identity.id, jwt: SERVICE_ACCOUNT_JWT, client: {} });

    // Assert
    expect(gatewayConnection.platformRequests).toEqual([
      { gatewayId: "gateway-1", targetHost: "https://kubernetes.default.svc.cluster.local", targetPort: 443 }
    ]);
    expect(gatewayConnection.proxyRequests[0].protocol).toBe(GatewayProxyProtocol.Http);
    expect(kubernetesClient.gatewayReviews).toEqual([
      expect.objectContaining({
        host: "http://localhost",
        port: FakeGatewayConnectionService.proxyPort,
        gatewayIdForLog: "gateway-1",
        serviceAccountJwt: SERVICE_ACCOUNT_JWT
      })
    ]);
  });

  test("should tunnel to the API server through a healthy member of the pool", async () => {
    // Setup
    const { service, kubernetesClient, gatewayConnection, gatewayRouting, identity } = await build({
      attached: { gatewayPoolId: "pool-1" }
    });
    gatewayRouting.setPool("pool-1", [{}]);

    // Action
    await service.login({ identityId: identity.id, jwt: SERVICE_ACCOUNT_JWT, client: {} });

    // Assert
    expect(gatewayRouting.attempts).toEqual(["pool-1-gateway-0"]);
    expect(gatewayConnection.platformRequests).toEqual([
      { gatewayId: "pool-1-gateway-0", targetHost: "k8s.example.com", targetPort: 6443 }
    ]);
    expect(gatewayConnection.proxyRequests[0].protocol).toBe(GatewayProxyProtocol.Tcp);
    expect(kubernetesClient.reviews).toEqual([
      expect.objectContaining({
        host: "https://localhost",
        port: FakeGatewayConnectionService.proxyPort,
        isThroughGateway: true
      })
    ]);
  });

  test("should refuse a review that failed or did not authenticate the token", async () => {
    // Setup
    const { service, kubernetesClient, identity } = await build({ attached: {} });
    const details = { identityId: identity.id, orgId: ORG_ID, identityName: "k8s-identity" };

    // Action
    const login = async (review: unknown) => {
      kubernetesClient.review = review as never;
      return service
        .login({ identityId: identity.id, jwt: SERVICE_ACCOUNT_JWT, client: {} })
        .catch((err: Error) => err);
    };
    const failed = await login({ status: { error: "token has expired" } });
    const unauthenticated = await login({ status: { authenticated: false } });

    // Assert
    expect(failed).toBeInstanceOf(AuthenticationRefusedError);
    expect(failed).toMatchObject({
      name: "KubernetesTokenReviewError",
      message: "token has expired",
      details: { reasonCode: "token_review_error", ...details }
    });
    expect(unauthenticated).toMatchObject({
      name: "KubernetesTokenReviewError",
      message: "Kubernetes token not authenticated",
      details: { reasonCode: "token_not_authenticated", ...details }
    });
  });

  test("should refuse a service account outside the allowed namespaces", async () => {
    // Setup
    const { service, kubernetesClient, admin, identity } = await build({ attached: { allowedNamespaces: "prod" } });
    kubernetesClient.review = authenticatedReview({ username: "system:serviceaccount:default:api" });

    // Action
    const result = service.login({ identityId: identity.id, jwt: SERVICE_ACCOUNT_JWT, client: {} });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "AuthenticationRefusedError",
      message: "Access denied: K8s namespace not allowed.",
      details: { reasonCode: "namespace_not_allowed" }
    });
    expect(admin.accessTokenService.issued).toHaveLength(0);
  });

  test("should answer an identity without Kubernetes Auth as not found", async () => {
    // Setup
    const { service, kubernetesClient, identity } = await build();

    // Action
    const result = service.login({ identityId: identity.id, jwt: SERVICE_ACCOUNT_JWT, client: {} });

    // Assert
    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
    await expect(result).rejects.toMatchObject({
      message: "Kubernetes auth method not found for identity, did you configure Kubernetes auth?"
    });
    expect(kubernetesClient.reviews).toHaveLength(0);
  });

  test("should refuse a config still pinned to a retired gateway before reviewing", async () => {
    // Setup
    const { service, kubernetesClient, identity } = await build({ attached: { retiredGatewayId: "gateway-v1" } });

    // Action
    const result = service.login({ identityId: identity.id, jwt: SERVICE_ACCOUNT_JWT, client: {} });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: getRetiredGatewayMessage("This Kubernetes auth method")
    });
    expect(kubernetesClient.reviews).toHaveLength(0);
  });

  test("should wrap an unexpected failure as a Kubernetes login error", async () => {
    // Setup
    const { service, kubernetesClient, identity } = await build({ attached: {} });
    kubernetesClient.reviewError = new Error("socket hang up");

    // Action
    const result = service.login({ identityId: identity.id, jwt: SERVICE_ACCOUNT_JWT, client: {} });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toMatchObject({ name: "KubernetesAuthLoginError", message: "socket hang up" });
  });
});

describe("KubernetesAuthService.attach", () => {
  test("should refuse a gateway-mode template whose gateway was deleted", async () => {
    // Setup
    const { service, admin, identity, seedTemplate } = await build();
    const template = seedTemplate(DEGRADED_GATEWAY_TEMPLATE);

    // Action
    const result = service.attach(attachInput(identity.id, { templateId: template.id }));

    // Assert
    await expect(result).rejects.toThrow("Cannot use auth template 'auth-template'");
    expect(await admin.stores.kubernetesAuthStore.findByIdentityId(identity.id)).toBeNull();
  });

  test("should refuse a template whose private host lost its gateway, with or without a scheme", async () => {
    // Setup
    const { service, admin, identity, seedTemplate } = await build();
    const withScheme = seedTemplate({ ...API_TEMPLATE, kubernetesHost: PRIVATE_HOST });
    const withoutScheme = seedTemplate({ ...API_TEMPLATE, kubernetesHost: "10.0.0.1:6443" });

    // Action
    const schemed = service.attach(attachInput(identity.id, { templateId: withScheme.id }));
    const schemeless = service.attach(attachInput(identity.id, { templateId: withoutScheme.id }));

    // Assert
    await expect(schemed).rejects.toThrow("Local IPs not allowed as URL");
    await expect(schemeless).rejects.toThrow("Local IPs not allowed as URL");
    expect(await admin.stores.kubernetesAuthStore.findByIdentityId(identity.id)).toBeNull();
  });

  test("should attach a healthy direct template without answering its reviewer JWT", async () => {
    // Setup
    const { service, admin, kubernetesClient, identity, seedTemplate } = await build();
    const template = seedTemplate(API_TEMPLATE);

    // Action
    const attached = await service.attach(attachInput(identity.id, { templateId: template.id }));

    // Assert
    expect(attached).toMatchObject({
      templateId: template.id,
      kubernetesHost: PUBLIC_HOST,
      isTokenReviewerJwtTemplateSourced: true,
      tokenReviewerJwt: "",
      hasTokenReviewerJwt: true,
      orgId: ORG_ID
    });
    expect(kubernetesClient.hostProbes[0].kubernetesHost).toBe(PUBLIC_HOST);
    expect(kubernetesClient.reviewerProbes[0].tokenReviewerJwt).toBe("reviewer-jwt");
    expect(admin.emitted[0].data).toMatchObject({ change: IdentityAuthMethodChange.Added });
  });

  test("should lock the template before inserting the link", async () => {
    // Setup
    const { service, admin, templateLinks, identity, seedTemplate } = await build();
    const template = seedTemplate(API_TEMPLATE);
    const order: string[] = [];
    templateLinks.onLock = () => order.push("lock");
    const insert = admin.stores.kubernetesAuthStore.insert.bind(admin.stores.kubernetesAuthStore);
    vi.spyOn(admin.stores.kubernetesAuthStore, "insert").mockImplementation(async (config) => {
      order.push("insert");
      return insert(config);
    });

    // Action
    await service.attach(attachInput(identity.id, { templateId: template.id }));

    // Assert
    expect(order).toEqual(["lock", "insert"]);
  });

  test("should refuse an attach when the template changed after it was checked", async () => {
    // Setup
    const { service, admin, templateLinks, identity, seedTemplate } = await build();
    const template = seedTemplate(API_TEMPLATE);
    templateLinks.onLock = (templateId) => {
      templateLinks.templates.set(templateId, { ...template, updatedAt: new Date("2026-10-01T00:00:01Z") });
    };

    // Action
    const result = service.attach(attachInput(identity.id, { templateId: template.id }));

    // Assert
    await expect(result).rejects.toBeInstanceOf(StateConflictError);
    expect(await admin.stores.kubernetesAuthStore.findByIdentityId(identity.id)).toBeNull();
  });

  test("should probe through the gateway with its own service account in gateway mode", async () => {
    // Setup
    const { service, kubernetesClient, gatewayRead, identity } = await build();
    const gateway = gatewayRead.addGateway({ orgId: ORG_ID });

    // Action
    const attached = await service.attach(
      attachInput(identity.id, { tokenReviewMode: KubernetesTokenReviewMode.Gateway, gatewayId: gateway.id })
    );

    // Assert
    expect(attached.gatewayId).toBe(gateway.id);
    expect(kubernetesClient.tunnelled).toEqual([
      expect.objectContaining({
        method: "get",
        url: `http://localhost:${FakeGatewayConnectionService.proxyPort}/version`,
        headers: { "x-infisical-action": GatewayHttpProxyActions.UseGatewayK8sServiceAccount }
      }),
      expect.objectContaining({ method: "post" })
    ]);
  });

  test("should refuse a gateway the plan, the org or the actor's permissions do not allow", async () => {
    // Setup
    const withoutPlan = await build({ plan: { gateway: false, gatewayPool: false } });
    const withoutGateway = await build();
    const withoutPermission = await build({ canAttachGateways: false });
    const gateway = withoutPermission.gatewayRead.addGateway({ orgId: ORG_ID });

    // Action
    const planResult = withoutPlan.service.attach(
      attachInput(withoutPlan.identity.id, { gatewayId: "gateway-1", kubernetesHost: STORED_HOST })
    );
    const missingResult = withoutGateway.service.attach(
      attachInput(withoutGateway.identity.id, { gatewayId: "gateway-1", kubernetesHost: STORED_HOST })
    );
    const permissionResult = withoutPermission.service.attach(
      attachInput(withoutPermission.identity.id, { gatewayId: gateway.id, kubernetesHost: STORED_HOST })
    );

    // Assert
    await expect(planResult).rejects.toThrow(
      "Your current plan does not support gateway usage with identity k8s auth. Please upgrade your plan or contact Infisical Sales for assistance."
    );
    await expect(missingResult).rejects.toMatchObject({
      name: "EntityNotFoundError",
      message: getMissingGatewayMessage("gateway-1")
    });
    await expect(permissionResult).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(withoutPermission.kubernetesClient.hostProbes).toHaveLength(0);
  });

  test("should refuse an identity that already has Kubernetes Auth", async () => {
    // Setup
    const { service, identity } = await build({ attached: {} });

    // Action
    const result = service.attach(attachInput(identity.id, { kubernetesHost: STORED_HOST }));

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "Failed to add Kubernetes Auth to already configured identity"
    });
  });
});

describe("KubernetesAuthService.update", () => {
  test("should refuse linking a degraded gateway-mode template", async () => {
    // Setup
    const { service, admin, identity, seedTemplate } = await build({ attached: {} });
    const template = seedTemplate(DEGRADED_GATEWAY_TEMPLATE);

    // Action
    const result = service.update({ actor: buildActor(), identityId: identity.id, templateId: template.id });

    // Assert
    await expect(result).rejects.toThrow("Cannot use auth template 'auth-template'");
    expect(admin.emitted).toHaveLength(0);
  });

  test("should refuse a link change when the template changed after it was checked", async () => {
    // Setup
    const { service, admin, templateLinks, identity, seedTemplate } = await build({ attached: {} });
    const template = seedTemplate(API_TEMPLATE);
    templateLinks.onLock = (templateId) => {
      templateLinks.templates.set(templateId, { ...template, updatedAt: new Date("2026-10-01T00:00:01Z") });
    };

    // Action
    const result = service.update({ actor: buildActor(), identityId: identity.id, templateId: template.id });

    // Assert
    await expect(result).rejects.toBeInstanceOf(StateConflictError);
    expect((await admin.stores.kubernetesAuthStore.findByIdentityId(identity.id))?.templateId).toBeNull();
  });

  test("should take no template lock on an update that links no template", async () => {
    // Setup
    const { service, templateLinks, identity } = await build({ attached: {} });

    // Action
    await service.update({ actor: buildActor(), identityId: identity.id, accessTokenTTL: 3600 });

    // Assert
    expect(templateLinks.locked).toEqual([]);
  });

  test.each([
    { name: "a blank JWT keeps it", tokenReviewerJwt: "", hasTokenReviewerJwt: true },
    { name: "a new JWT replaces it", tokenReviewerJwt: "new-reviewer-jwt", hasTokenReviewerJwt: true },
    { name: "null removes it", tokenReviewerJwt: null, hasTokenReviewerJwt: false }
  ])("should never answer the stored reviewer JWT: $name", async ({ tokenReviewerJwt, hasTokenReviewerJwt }) => {
    // Setup
    const { service, identity } = await build({ attached: { reviewerJwt: "stored-reviewer-jwt" } });

    // Action
    const updated = await service.update({ actor: buildActor(), identityId: identity.id, tokenReviewerJwt });

    // Assert
    expect(updated.tokenReviewerJwt).toBe("");
    expect(updated.hasTokenReviewerJwt).toBe(hasTokenReviewerJwt);
  });

  test.each([
    { name: "a host change", stored: {}, change: { kubernetesHost: "https://1.1.1.1" } },
    {
      name: "a gateway cleared by the pool field",
      stored: { gatewayV2Id: "gateway-id" },
      change: { gatewayPoolId: null }
    },
    { name: "a pool cleared by the gateway field", stored: { gatewayPoolId: "pool-id" }, change: { gatewayId: null } }
  ])("should refuse $name that does not resupply the stored JWT", async ({ stored, change }) => {
    // Setup
    const { service, admin, identity } = await build({ attached: { reviewerJwt: "stored-reviewer-jwt", ...stored } });

    // Action
    const result = service.update({ actor: buildActor(), identityId: identity.id, ...change });

    // Assert
    await expect(result).rejects.toThrow("requires supplying tokenReviewerJwt");
    expect(admin.emitted).toHaveLength(0);
  });

  test("should refuse an edit of a config pinned to a retired gateway unless it repoints the gateway", async () => {
    // Setup
    const { service, admin, gatewayRead, identity } = await build({ attached: { retiredGatewayId: "gateway-v1" } });
    const gateway = gatewayRead.addGateway({ orgId: ORG_ID });

    // Action
    const unchanged = await service
      .update({ actor: buildActor(), identityId: identity.id, accessTokenTTL: 3600 })
      .catch((err: Error) => err);
    const repointed = await service.update({ actor: buildActor(), identityId: identity.id, gatewayId: gateway.id });

    // Assert
    expect(unchanged).toBeInstanceOf(RuleViolationError);
    expect(unchanged).toMatchObject({ message: getRetiredGatewayMessage("This Kubernetes auth method") });
    expect(repointed.gatewayId).toBe(gateway.id);
    const stored = await admin.stores.kubernetesAuthStore.findByIdentityId(identity.id);
    expect(stored?.isPinnedToRetiredGateway).toBe(false);
  });
});

describe("KubernetesAuthService.get", () => {
  test("should answer the config with its CA cert and without its reviewer JWT", async () => {
    // Setup
    const { service, identity } = await build({ attached: { reviewerJwt: "stored-reviewer-jwt", caCert: "ca-pem" } });

    // Action
    const config = await service.get({ actor: buildActor(), identityId: identity.id });

    // Assert
    expect(config).toMatchObject({ caCert: "ca-pem", tokenReviewerJwt: "", hasTokenReviewerJwt: true, orgId: ORG_ID });
  });

  test("should answer a missing config as not found and an unattached method as a bad request", async () => {
    // Setup
    const missing = await build();
    const unattached = await build({ attached: {} });
    unattached.admin.seedManaged({ identity: unattached.identity, orgId: ORG_ID, authMethods: [] });

    // Action
    const missingResult = missing.service.get({ actor: buildActor(), identityId: missing.identity.id });
    const unattachedResult = unattached.service.get({ actor: buildActor(), identityId: unattached.identity.id });

    // Assert
    await expect(missingResult).rejects.toMatchObject({
      name: "EntityNotFoundError",
      message: `Failed to find Kubernetes Auth for identity with ID ${missing.identity.id}`
    });
    await expect(unattachedResult).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "The identity does not have Kubernetes Auth attached"
    });
  });
});

describe("KubernetesAuthService.revoke", () => {
  test("should delete the config, emit the removal and answer its current gateway as gatewayId", async () => {
    // Setup
    const { service, admin, identity } = await build({ attached: { gatewayV2Id: "gateway-2" } });

    // Action
    const revoked = await service.revoke({ actor: buildActor(), identityId: identity.id });

    // Assert
    expect(revoked).toMatchObject({ identityId: identity.id, gatewayId: "gateway-2", orgId: ORG_ID });
    expect(await admin.stores.kubernetesAuthStore.findByIdentityId(identity.id)).toBeNull();
    expect(admin.emitted[0].data).toMatchObject({ change: IdentityAuthMethodChange.Removed });
  });

  test("should refuse an identity without Kubernetes Auth", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.revoke({ actor: buildActor(), identityId: identity.id });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "The identity does not have kubernetes auth"
    });
  });
});
