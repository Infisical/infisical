import { beforeEach, describe, expect, test, vi } from "vitest";

import { ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { isScopeNarrowedRequest } from "@app/lib/request-context/oauth-delegation";

import { dynamicSecretServiceFactory } from "./dynamic-secret-service";
import { DynamicSecretStatus } from "./dynamic-secret-types";
import { DynamicSecretProviders } from "./providers/models";

vi.mock("@app/lib/request-context/oauth-delegation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/request-context/oauth-delegation")>()),
  isScopeNarrowedRequest: vi.fn().mockReturnValue(false)
}));

const createService = () => {
  const findProjectBySlug = vi.fn().mockResolvedValue(null);
  const service = dynamicSecretServiceFactory({
    projectDAL: { findProjectBySlug } as never
  } as never);
  return { service, findProjectBySlug };
};

const actor = { org: { id: "org-1" } } as never;
const ibmCredentials = {
  instanceUrl: "https://ibm.example.com",
  apiKey: "key",
  clientId: "id",
  clientSecret: "secret"
};

describe("dynamic secret provider lookups", () => {
  beforeEach(() => {
    vi.mocked(isScopeNarrowedRequest).mockReturnValue(false);
  });

  const lookups = [
    [
      "fetchAzureEntraIdUsers",
      (service: ReturnType<typeof createService>["service"]) =>
        service.fetchAzureEntraIdUsers({
          tenantId: "tenant",
          applicationId: "app",
          clientSecret: "secret",
          projectSlug: "project",
          actor
        })
    ],
    [
      "fetchIbmApiConnectOrgs",
      (service: ReturnType<typeof createService>["service"]) =>
        service.fetchIbmApiConnectOrgs({ ...ibmCredentials, projectSlug: "project", actor })
    ],
    [
      "fetchIbmApiConnectOrgCatalogs",
      (service: ReturnType<typeof createService>["service"]) =>
        service.fetchIbmApiConnectOrgCatalogs({ ...ibmCredentials, orgId: "org", projectSlug: "project", actor })
    ],
    [
      "fetchIbmApiConnectOrgApps",
      (service: ReturnType<typeof createService>["service"]) =>
        service.fetchIbmApiConnectOrgApps({
          ...ibmCredentials,
          orgId: "org",
          catalogId: "catalog",
          projectSlug: "project",
          actor
        })
    ]
  ] as const;

  test.each(lookups)("%s refuses a token limited by its scopes before looking anything up", async (_, lookUp) => {
    vi.mocked(isScopeNarrowedRequest).mockReturnValue(true);
    const { service, findProjectBySlug } = createService();

    await expect(lookUp(service)).rejects.toBeInstanceOf(ForbiddenRequestError);
    expect(findProjectBySlug).not.toHaveBeenCalled();
  });

  test.each(lookups)(
    "%s goes on to the project and permission checks for a session or a fully delegated token",
    async (_, lookUp) => {
      const { service, findProjectBySlug } = createService();

      await expect(lookUp(service)).rejects.toBeInstanceOf(NotFoundError);
      expect(findProjectBySlug).toHaveBeenCalledWith("project", "org-1");
    }
  );
});

describe("deleting an OAuth 2.0 dynamic secret", () => {
  const dynamicSecret = {
    id: "ds-1",
    name: "linear",
    type: DynamicSecretProviders.OAuth2,
    status: null,
    statusDetails: null,
    metadata: []
  };

  const createDeleteService = (revoke: () => Promise<void>) => {
    const calls: string[] = [];
    const dynamicSecretDAL = {
      findOne: vi.fn().mockResolvedValue(dynamicSecret),
      updateById: vi.fn(async (_id: string, data: { status: string | null }) => {
        calls.push(`status: ${data.status}`);
        return { ...dynamicSecret, ...data };
      }),
      deleteById: vi.fn(async () => {
        calls.push("delete");
        return dynamicSecret;
      })
    };
    const service = dynamicSecretServiceFactory({
      projectDAL: { findProjectBySlug: vi.fn().mockResolvedValue({ id: "proj-1" }) },
      secretsPermissionService: {
        getSecretsPermission: vi.fn().mockResolvedValue({ permission: { assert: vi.fn() } })
      },
      folderDAL: { findBySecretPath: vi.fn().mockResolvedValue({ id: "folder-1", path: "/" }) },
      dynamicSecretDAL,
      dynamicSecretLeaseDAL: { find: vi.fn().mockResolvedValue([]) },
      dynamicSecretOAuthConnectionService: {
        revokeConnectionsOfDynamicSecret: vi.fn(async () => {
          calls.push("revoke");
          await revoke();
        })
      }
    } as never);
    const remove = () =>
      service.deleteByName({
        actor,
        projectSlug: "proj",
        environmentSlug: "prod",
        path: "/",
        name: "linear",
        isForced: false
      });
    return { remove, calls, dynamicSecretDAL };
  };

  test("marks it as being deleted before revoking users' tokens, so no new tokens are stored meanwhile", async () => {
    const { remove, calls } = createDeleteService(async () => {});

    await remove();

    expect(calls).toEqual([`status: ${DynamicSecretStatus.Deleting}`, "revoke", "delete"]);
  });

  test("puts the status back when revoking fails, so the delete can be retried", async () => {
    const { remove, dynamicSecretDAL } = createDeleteService(async () => {
      throw new Error("KMS unavailable");
    });

    await expect(remove()).rejects.toThrow("KMS unavailable");

    expect(dynamicSecretDAL.updateById).toHaveBeenLastCalledWith("ds-1", { status: null, statusDetails: null });
    expect(dynamicSecretDAL.deleteById).not.toHaveBeenCalled();
  });
});

describe("getting an OAuth 2.0 dynamic secret's details", () => {
  const inputs = {
    grantType: "authorization-code",
    authorizationUrl: "https://linear.app/oauth/authorize",
    tokenUrl: "https://api.linear.app/oauth/token",
    clientId: "client-1",
    clientAuth: { method: "client_secret_post", clientSecret: "secret-1" }
  };

  const createDetailsService = (canEdit: boolean) => {
    const permission = {
      assert: vi.fn(),
      can: vi.fn(({ action }: { action: string }) => canEdit || action !== "edit-root-credential")
    };
    return dynamicSecretServiceFactory({
      projectDAL: { findProjectBySlug: vi.fn().mockResolvedValue({ id: "proj-1" }) },
      secretsPermissionService: { getSecretsPermission: vi.fn().mockResolvedValue({ permission }) },
      folderDAL: { findBySecretPath: vi.fn().mockResolvedValue({ id: "folder-1" }) },
      dynamicSecretDAL: {
        findOne: vi.fn().mockResolvedValue({
          id: "ds-1",
          name: "linear",
          type: DynamicSecretProviders.OAuth2,
          metadata: [],
          encryptedInput: Buffer.from(JSON.stringify(inputs))
        })
      },
      kmsDataKeyService: {
        createCipherPairWithDataKey: vi.fn().mockResolvedValue({
          decryptor: ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob
        })
      },
      dynamicSecretProviders: {
        [DynamicSecretProviders.OAuth2]: { validateProviderInputs: vi.fn(async (stored: unknown) => stored) }
      }
    } as never);
  };
  const get = (service: ReturnType<typeof createDetailsService>) =>
    service.getDetails({ actor, name: "linear", projectSlug: "project", environmentSlug: "prod", path: "/" });

  test("gives someone who can't edit it the grant type but not the inputs", async () => {
    const details = await get(createDetailsService(false));

    expect(details.grantType).toBe("authorization-code");
    expect(details.inputs).toBeNull();
  });

  test("gives someone who can edit it the inputs without the client secret", async () => {
    const details = await get(createDetailsService(true));

    expect(details.grantType).toBe("authorization-code");
    expect(details.inputs).toMatchObject({ clientId: "client-1" });
    expect(JSON.stringify(details.inputs)).not.toContain("secret-1");
  });
});
