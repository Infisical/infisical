import { IdentityAuthMethod } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError } from "@app/lib/errors";

import { identityTokenAuthServiceFactory } from "./identity-token-auth-service";

const config = { isCloud: true };

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getConfig: () => config
}));

vi.mock("../identity/identity-auth-permission-fns", () => ({
  assertIdentityAuthAccessAllowed: vi.fn().mockResolvedValue(undefined)
}));

vi.mock("../super-admin/super-admin-fns", () => ({
  validateIdentityUpdateForSuperAdminPrivileges: vi.fn().mockResolvedValue(undefined)
}));

vi.mock("../membership-identity/membership-identity-fns", () => ({
  shouldRecordIdentityLastLogin: vi.fn().mockResolvedValue(false),
  recordIdentityLastLogin: vi.fn()
}));

vi.mock("@app/services/identity/identity-auth-method-events", () => ({
  emitIdentityAuthMethodChanged: vi.fn().mockResolvedValue(undefined),
  IdentityAuthMethodChange: { CredentialAdded: "credential-added" }
}));

const ORG_ID = "org-1";
const IDENTITY_ID = "identity-1";
const ACTOR = {
  principal: { type: ActorType.USER, id: "user-1" },
  org: { id: ORG_ID, rootOrgId: ORG_ID }
} as unknown as TActorContext;

const createService = ({ cap, used }: { cap: number | null; used: number }) => {
  const tx = { marker: "tx" };
  const identityAccessTokenDAL = {
    countActiveByIdentityAndAuthMethod: vi.fn().mockResolvedValue(used)
  };
  const identityAccessTokenService = {
    issueIdentityAccessToken: vi.fn().mockResolvedValue({
      accessToken: "token",
      identityAccessToken: { id: "token-1" }
    })
  };
  const service = identityTokenAuthServiceFactory({
    identityTokenAuthDAL: {
      findOne: vi.fn().mockResolvedValue({
        accessTokenTTL: 3600,
        accessTokenMaxTTL: 3600,
        accessTokenNumUsesLimit: 0,
        accessTokenTrustedIps: []
      }),
      transaction: vi.fn().mockImplementation(async (cb: (t: unknown) => Promise<unknown>) => cb(tx))
    },
    membershipIdentityDAL: {
      getIdentityById: vi.fn().mockResolvedValue({
        scopeOrgId: ORG_ID,
        identity: {
          id: IDENTITY_ID,
          orgId: ORG_ID,
          name: "ci-bot",
          projectId: null,
          authMethods: [IdentityAuthMethod.TOKEN_AUTH]
        }
      })
    },
    identityAccessTokenDAL,
    identityAccessTokenService,
    orgDAL: { findById: vi.fn().mockResolvedValue({ id: ORG_ID, slug: "org", rootOrgId: null, parentOrgId: null }) },
    licenseService: new FakeLicenseService().setPlan(ORG_ID, { platformTokenAuthTokensPerIdentityLimit: cap })
  } as unknown as Parameters<typeof identityTokenAuthServiceFactory>[0]);

  return { service, identityAccessTokenDAL, identityAccessTokenService, tx };
};

const createToken = (service: ReturnType<typeof createService>["service"]) =>
  service.createTokenAuthToken({ actor: ACTOR, identityId: IDENTITY_ID, name: "deploy" });

describe("createTokenAuthToken resource limit", () => {
  beforeEach(() => {
    config.isCloud = true;
  });

  test("refuses a token past the cap", async () => {
    const { service, identityAccessTokenService } = createService({ cap: 3, used: 3 });

    await expect(createToken(service)).rejects.toThrow(BadRequestError);
    await expect(createToken(service)).rejects.toThrow(
      "Machine identity 'ci-bot' already has the maximum of 3 tokens."
    );
    expect(identityAccessTokenService.issueIdentityAccessToken).not.toHaveBeenCalled();
  });

  test("allows a token that lands on the cap, counting active Token Auth tokens in the transaction", async () => {
    const { service, identityAccessTokenDAL, identityAccessTokenService, tx } = createService({ cap: 3, used: 2 });

    await expect(createToken(service)).resolves.toMatchObject({ accessToken: "token" });
    expect(identityAccessTokenDAL.countActiveByIdentityAndAuthMethod).toHaveBeenCalledWith(
      { identityId: IDENTITY_ID, authMethod: IdentityAuthMethod.TOKEN_AUTH },
      tx
    );
    expect(identityAccessTokenService.issueIdentityAccessToken).toHaveBeenCalled();
  });

  test("does not count when the plan has no cap", async () => {
    const { service, identityAccessTokenDAL } = createService({ cap: null, used: 1000 });

    await expect(createToken(service)).resolves.toBeDefined();
    expect(identityAccessTokenDAL.countActiveByIdentityAndAuthMethod).not.toHaveBeenCalled();
  });
});
