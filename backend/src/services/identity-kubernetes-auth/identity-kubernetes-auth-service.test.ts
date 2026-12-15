import { beforeEach, describe, expect, it, vi } from "vitest";

import { IdentityAuthMethod } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { TKubernetesTemplateFields } from "@app/ee/services/identity-auth-template/identity-auth-template-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { ConflictError } from "@app/lib/errors";

import { identityKubernetesAuthServiceFactory } from "./identity-kubernetes-auth-service";
import { IdentityKubernetesAuthTokenReviewMode } from "./identity-kubernetes-auth-types";

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ isDevelopmentMode: false, ALLOW_INTERNAL_IP_CONNECTIONS: false })
}));

// the real logger is initialized at server boot; the connectivity log lines on the
// happy path would otherwise dereference undefined
vi.mock("@app/lib/logger", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@app/lib/logger")>();
  return { ...actual, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } };
});

vi.mock("../super-admin/super-admin-fns", () => ({
  validateIdentityUpdateForSuperAdminPrivileges: vi.fn()
}));

// keep the pure cross-field checks real and stub only the outbound connectivity probes,
// so the suite exercises the actual validation without touching the network
vi.mock("./identity-kubernetes-auth-validators", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./identity-kubernetes-auth-validators")>();
  return {
    ...actual,
    validateKubernetesHostConnectivity: vi.fn().mockResolvedValue(undefined),
    validateTokenReviewerPermissions: vi.fn().mockResolvedValue(undefined)
  };
});

const ORG_ID = "org-id";
const IDENTITY_ID = "identity-id";
const TEMPLATE_ID = "template-id";
const PRIVATE_HOST = "https://10.0.0.1";
// a literal IP keeps the suite hermetic: blockLocalAndPrivateIpAddresses skips the DNS lookup
const PUBLIC_HOST = "https://8.8.8.8";

const NO_GATEWAY = { gatewayId: null, gatewayV2Id: null, gatewayPoolId: null };

const createService = ({
  templateBlobFields = {
    kubernetesHost: PUBLIC_HOST,
    tokenReviewMode: IdentityKubernetesAuthTokenReviewMode.Api,
    tokenReviewerJwt: "reviewer-jwt",
    allowedAudience: ""
  },
  templateGatewayColumns = NO_GATEWAY,
  identityAuthMethods = [] as string[],
  storedAuthOverrides = {} as Record<string, unknown>
}: {
  templateBlobFields?: TKubernetesTemplateFields;
  templateGatewayColumns?: typeof NO_GATEWAY;
  identityAuthMethods?: string[];
  storedAuthOverrides?: Record<string, unknown>;
} = {}) => {
  const templateRow = {
    id: TEMPLATE_ID,
    orgId: ORG_ID,
    name: "auth-template",
    authMethod: "kubernetes",
    // the fake cipher pair below round-trips plaintext, so the "encrypted" blob is the JSON
    templateFields: Buffer.from(JSON.stringify(templateBlobFields)),
    updatedAt: new Date("2026-10-01T00:00:00Z"),
    ...templateGatewayColumns
  };

  const identityAuthTemplateDAL = {
    findByIdAndOrgId: vi.fn().mockResolvedValue(templateRow),
    findByIdForShare: vi.fn().mockResolvedValue(templateRow)
  };

  const storedAuthRow = {
    id: "k8s-auth-id",
    identityId: IDENTITY_ID,
    templateId: null,
    accessTokenTTL: 0,
    accessTokenMaxTTL: 0,
    accessTokenNumUsesLimit: 0,
    accessTokenTrustedIps: [],
    kubernetesHost: PUBLIC_HOST,
    tokenReviewMode: IdentityKubernetesAuthTokenReviewMode.Api,
    allowedAudience: "",
    isTokenReviewerJwtTemplateSourced: false,
    verifyTlsCertificate: false,
    encryptedKubernetesCaCertificate: null,
    encryptedKubernetesTokenReviewerJwt: null,
    ...NO_GATEWAY,
    ...storedAuthOverrides
  };

  const identityKubernetesAuthDAL = {
    create: vi.fn().mockImplementation((data: Record<string, unknown>) => ({ id: "k8s-auth-id", ...data })),
    findOne: vi.fn().mockResolvedValue(storedAuthRow),
    updateById: vi.fn().mockImplementation((id: string, data: Record<string, unknown>) => ({
      ...storedAuthRow,
      ...data
    })),
    delete: vi.fn(),
    transaction: vi.fn().mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => cb({}))
  };

  const service = identityKubernetesAuthServiceFactory({
    identityDAL: { findById: vi.fn() },
    identityKubernetesAuthDAL,
    identityAccessTokenDAL: { delete: vi.fn() },
    identityAuthTemplateDAL,
    membershipIdentityDAL: {
      findOne: vi.fn(),
      update: vi.fn(),
      getIdentityById: vi.fn().mockResolvedValue({
        scopeOrgId: ORG_ID,
        identity: { id: IDENTITY_ID, orgId: ORG_ID, projectId: null, authMethods: identityAuthMethods }
      })
    },
    keyStore: { setItemWithExpiryNX: vi.fn() },
    orgPermissionService: {
      getOrgPermission: vi
        .fn()
        .mockResolvedValue(Permission.fromRules({ rules: [{ action: "manage", subject: "all" }] })),
      getGrantPermissions: vi.fn().mockResolvedValue([])
    },
    projectPermissionService: { getProjectPermission: vi.fn(), getGrantPermissions: vi.fn().mockResolvedValue([]) },
    secretsPermissionService: { getFolderGrantPermissions: vi.fn().mockResolvedValue([]) },
    actorGrantsService: { getActorGrants: vi.fn() },
    licenseService: new FakeLicenseService().setPlan(ORG_ID, {
      machineIdentityAuthTemplates: true,
      gateway: true,
      gatewayPool: true,
      ipAllowlisting: true
    }),
    kmsDataKeyService: {
      createCipherPairWithDataKey: vi.fn().mockResolvedValue({
        encryptor: ({ plainText }: { plainText: Buffer }) => ({ cipherTextBlob: plainText }),
        decryptor: ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob
      })
    },
    gatewayConnectionService: {},
    gatewayReadService: {
      findGatewayById: vi.fn().mockResolvedValue(null),
      findPoolById: vi.fn().mockResolvedValue(null)
    },
    gatewayRoutingService: { pickHealthyGateway: vi.fn(), runWithPoolFailover: vi.fn() },
    gatewayAttachService: { assertIndividualGatewayAllowed: vi.fn().mockResolvedValue(undefined) },
    orgDAL: {
      findOne: vi.fn(),
      findEffectiveOrgMembership: vi.fn()
    },
    identityAccessTokenService: {
      issueIdentityAccessToken: vi.fn(),
      revokeTokensForIdentityAuthMethod: vi.fn(),
      invalidateTrustedIpsCache: vi.fn()
    },
    eventEmitter: { emit: vi.fn() }
  } as unknown as Parameters<typeof identityKubernetesAuthServiceFactory>[0]);

  return { service, identityKubernetesAuthDAL, identityAuthTemplateDAL, templateRow };
};

const baseActor = {
  actor: {
    principal: { type: ActorType.USER, id: "actor-id" },
    org: { id: ORG_ID, shouldUseNewPrivilegeSystem: true }
  } as unknown as TActorContext
};

const attachWithTemplate = (service: ReturnType<typeof createService>["service"]) =>
  service.attachKubernetesAuth({
    ...baseActor,
    identityId: IDENTITY_ID,
    templateId: TEMPLATE_ID,
    allowedNames: "",
    allowedNamespaces: "",
    accessTokenTTL: 7200,
    accessTokenMaxTTL: 7200,
    accessTokenNumUsesLimit: 0,
    accessTokenTrustedIps: [{ ipAddress: "0.0.0.0/0" }]
  } as unknown as Parameters<typeof service.attachKubernetesAuth>[0]);

const updateWithTemplate = (service: ReturnType<typeof createService>["service"]) =>
  service.updateKubernetesAuth({
    ...baseActor,
    identityId: IDENTITY_ID,
    templateId: TEMPLATE_ID
  } as unknown as Parameters<typeof service.updateKubernetesAuth>[0]);

describe("identityKubernetesAuthServiceFactory template attach validation", () => {
  beforeEach(() => vi.clearAllMocks());

  it("rejects attaching a gateway-mode template whose gateway was deleted", async () => {
    // ON DELETE SET NULL clears the template's gateway columns out-of-band, leaving a config
    // that would attach cleanly and then fail every login
    const { service, identityKubernetesAuthDAL } = createService({
      templateBlobFields: { tokenReviewMode: IdentityKubernetesAuthTokenReviewMode.Gateway, allowedAudience: "" },
      templateGatewayColumns: NO_GATEWAY
    });

    await expect(attachWithTemplate(service)).rejects.toThrow("Cannot use auth template 'auth-template'");
    expect(identityKubernetesAuthDAL.create).not.toHaveBeenCalled();
  });

  it("rejects attaching a template whose private host lost its gateway", async () => {
    const { service, identityKubernetesAuthDAL } = createService({
      templateBlobFields: {
        kubernetesHost: PRIVATE_HOST,
        tokenReviewMode: IdentityKubernetesAuthTokenReviewMode.Api,
        tokenReviewerJwt: "reviewer-jwt",
        allowedAudience: ""
      },
      templateGatewayColumns: NO_GATEWAY
    });

    await expect(attachWithTemplate(service)).rejects.toThrow("Local IPs not allowed as URL");
    expect(identityKubernetesAuthDAL.create).not.toHaveBeenCalled();
  });

  it("rejects a scheme-less private host (block sees the same URL the dial sites use)", async () => {
    // the stored host may legally omit a scheme; without normalization new URL() inside
    // the block throws a TypeError instead of validating the host
    const { service, identityKubernetesAuthDAL } = createService({
      templateBlobFields: {
        kubernetesHost: "10.0.0.1:6443",
        tokenReviewMode: IdentityKubernetesAuthTokenReviewMode.Api,
        tokenReviewerJwt: "reviewer-jwt",
        allowedAudience: ""
      },
      templateGatewayColumns: NO_GATEWAY
    });

    await expect(attachWithTemplate(service)).rejects.toThrow("Local IPs not allowed as URL");
    expect(identityKubernetesAuthDAL.create).not.toHaveBeenCalled();
  });

  it("attaches a healthy direct-dial template", async () => {
    const { service, identityKubernetesAuthDAL } = createService();

    await attachWithTemplate(service);

    expect(identityKubernetesAuthDAL.create).toHaveBeenCalledWith(
      expect.objectContaining({ templateId: TEMPLATE_ID, kubernetesHost: PUBLIC_HOST }),
      expect.anything()
    );
  });

  it("rejects linking a degraded gateway-mode template on update", async () => {
    const { service, identityKubernetesAuthDAL } = createService({
      templateBlobFields: { tokenReviewMode: IdentityKubernetesAuthTokenReviewMode.Gateway, allowedAudience: "" },
      templateGatewayColumns: NO_GATEWAY,
      identityAuthMethods: [IdentityAuthMethod.KUBERNETES_AUTH]
    });

    await expect(updateWithTemplate(service)).rejects.toThrow("Cannot use auth template 'auth-template'");
    expect(identityKubernetesAuthDAL.updateById).not.toHaveBeenCalled();
  });
});

describe("identityKubernetesAuthServiceFactory template lock", () => {
  beforeEach(() => vi.clearAllMocks());

  it("holds the template row before inserting the link", async () => {
    const { service, identityKubernetesAuthDAL, identityAuthTemplateDAL, templateRow } = createService();
    const order: string[] = [];
    identityAuthTemplateDAL.findByIdForShare.mockImplementation(async () => {
      order.push("lock");
      return templateRow;
    });
    identityKubernetesAuthDAL.create.mockImplementation(async (data: Record<string, unknown>) => {
      order.push("create");
      return { id: "k8s-auth-id", ...data };
    });

    await attachWithTemplate(service);

    expect(order).toEqual(["lock", "create"]);
  });

  it("rejects an attach when the template was edited after it was validated", async () => {
    const { service, identityKubernetesAuthDAL, identityAuthTemplateDAL, templateRow } = createService();
    identityAuthTemplateDAL.findByIdForShare.mockResolvedValue({
      ...templateRow,
      updatedAt: new Date("2026-10-01T00:00:01Z")
    });

    await expect(attachWithTemplate(service)).rejects.toBeInstanceOf(ConflictError);
    expect(identityKubernetesAuthDAL.create).not.toHaveBeenCalled();
  });

  it("rejects a link change on update when the template was edited after it was validated", async () => {
    const { service, identityKubernetesAuthDAL, identityAuthTemplateDAL, templateRow } = createService({
      identityAuthMethods: [IdentityAuthMethod.KUBERNETES_AUTH]
    });
    identityAuthTemplateDAL.findByIdForShare.mockResolvedValue({
      ...templateRow,
      updatedAt: new Date("2026-10-01T00:00:01Z")
    });

    await expect(updateWithTemplate(service)).rejects.toBeInstanceOf(ConflictError);
    expect(identityKubernetesAuthDAL.updateById).not.toHaveBeenCalled();
  });

  it("takes no template lock on an update that does not link a template", async () => {
    const { service, identityAuthTemplateDAL } = createService({
      identityAuthMethods: [IdentityAuthMethod.KUBERNETES_AUTH]
    });

    await service.updateKubernetesAuth({
      ...baseActor,
      identityId: IDENTITY_ID,
      accessTokenTTL: 3600
    } as unknown as Parameters<typeof service.updateKubernetesAuth>[0]);

    expect(identityAuthTemplateDAL.findByIdForShare).not.toHaveBeenCalled();
  });
});

describe("identityKubernetesAuthServiceFactory stored reviewer JWT", () => {
  beforeEach(() => vi.clearAllMocks());

  const withStoredJwt = (overrides: Record<string, unknown> = {}) =>
    createService({
      identityAuthMethods: [IdentityAuthMethod.KUBERNETES_AUTH],
      storedAuthOverrides: { encryptedKubernetesTokenReviewerJwt: Buffer.from("stored-reviewer-jwt"), ...overrides }
    });

  it("reports a stored JWT without returning it", async () => {
    const { service } = withStoredJwt();

    const config = await service.getKubernetesAuth({
      ...baseActor,
      identityId: IDENTITY_ID
    } as unknown as Parameters<typeof service.getKubernetesAuth>[0]);

    expect(config.tokenReviewerJwt).toBe("");
    expect(config.hasTokenReviewerJwt).toBe(true);
  });

  it("attaches without returning the JWT", async () => {
    const { service } = createService();

    const config = await attachWithTemplate(service);

    expect(config.tokenReviewerJwt).toBe("");
    expect(config.hasTokenReviewerJwt).toBe(true);
  });

  it.each([
    { name: "a blank JWT keeps it", tokenReviewerJwt: "", hasTokenReviewerJwt: true },
    { name: "a new JWT replaces it", tokenReviewerJwt: "new-reviewer-jwt", hasTokenReviewerJwt: true },
    { name: "null removes it", tokenReviewerJwt: null, hasTokenReviewerJwt: false }
  ])("updates without returning the JWT: $name", async ({ tokenReviewerJwt, hasTokenReviewerJwt }) => {
    const { service } = withStoredJwt();

    const config = await service.updateKubernetesAuth({
      ...baseActor,
      identityId: IDENTITY_ID,
      tokenReviewerJwt
    } as unknown as Parameters<typeof service.updateKubernetesAuth>[0]);

    expect(config.tokenReviewerJwt).toBe("");
    expect(config.hasTokenReviewerJwt).toBe(hasTokenReviewerJwt);
  });

  it.each([
    { name: "a host change", stored: {}, change: { kubernetesHost: "https://1.1.1.1" } },
    {
      name: "a gateway cleared by the pool field",
      stored: { gatewayV2Id: "gateway-id" },
      change: { gatewayPoolId: null }
    },
    { name: "a pool cleared by the gateway field", stored: { gatewayPoolId: "pool-id" }, change: { gatewayId: null } }
  ])("rejects $name that does not resupply the stored JWT", async ({ stored, change }) => {
    const { service, identityKubernetesAuthDAL } = withStoredJwt(stored);

    await expect(
      service.updateKubernetesAuth({
        ...baseActor,
        identityId: IDENTITY_ID,
        ...change
      } as unknown as Parameters<typeof service.updateKubernetesAuth>[0])
    ).rejects.toThrow("requires supplying tokenReviewerJwt");
    expect(identityKubernetesAuthDAL.updateById).not.toHaveBeenCalled();
  });
});
