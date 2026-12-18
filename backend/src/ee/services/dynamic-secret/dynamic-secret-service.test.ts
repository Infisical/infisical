import { beforeEach, describe, expect, test, vi } from "vitest";

import { ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { isScopeNarrowedRequest } from "@app/lib/request-context/oauth-delegation";

import { dynamicSecretServiceFactory } from "./dynamic-secret-service";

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
