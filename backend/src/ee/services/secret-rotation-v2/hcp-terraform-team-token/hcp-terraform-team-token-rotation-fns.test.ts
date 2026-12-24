/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument */
import { AxiosError } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { postMock, deleteMock } = vi.hoisted(() => ({
  postMock: vi.fn(),
  deleteMock: vi.fn()
}));

vi.mock("@app/lib/config/request", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/request")>()),
  request: {
    post: (...args: unknown[]) => (postMock as any)(...args),
    delete: (...args: unknown[]) => (deleteMock as any)(...args)
  }
}));

vi.mock("@app/lib/logger", () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

// eslint-disable-next-line import/first
import { logger } from "@app/lib/logger";
// eslint-disable-next-line import/first
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

// eslint-disable-next-line import/first
import { hcpTerraformTeamTokenRotationFactory } from "./hcp-terraform-team-token-rotation-fns";

const NOW = new Date("2026-11-18T15:30:00.000Z");
const EXPIRED_AT = "2027-01-20T15:30:00.000Z";
const TEAM_ID = "team-1";
const API_TOKEN = "atlasv1.connection-api-token-secret";
const ISSUED_TOKEN = "atlasv1.issued-team-token-value";
const OLD_TOKEN = "atlasv1.previously-issued-token";
const NEW_TOKEN_ID = "at-new";
const ACTIVE_TOKEN_ID = "at-active";
const INACTIVE_TOKEN_ID = "at-inactive";

const createUrl = `${IntegrationUrls.TERRAFORM_CLOUD_API_URL}/api/v2/teams/${encodeURIComponent(TEAM_ID)}/authentication-tokens`;
const deleteUrl = (tokenId: string) =>
  `${IntegrationUrls.TERRAFORM_CLOUD_API_URL}/api/v2/authentication-tokens/${encodeURIComponent(tokenId)}`;

const axiosError = (status: number, detail: string) =>
  new AxiosError(`Request failed with status code ${status}`, "ERR_BAD_REQUEST", undefined, undefined, {
    status,
    statusText: String(status),
    headers: {},
    config: {} as any,
    data: { errors: [{ detail }] }
  });

const rotation = (description: string | undefined = "prefix") =>
  ({
    id: "rotation-1",
    connection: { credentials: { apiToken: API_TOKEN } },
    rotationInterval: 30,
    parameters: { organizationName: "acme", teamId: TEAM_ID, description },
    secretsMapping: { tokenId: "HCP_TERRAFORM_TEAM_TOKEN_ID", token: "HCP_TERRAFORM_TEAM_TOKEN" },
    activeIndex: 0
  }) as any;

const build = (description?: string) =>
  hcpTerraformTeamTokenRotationFactory(
    rotation(description),
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any
  );

const issuedTokenResponse = () => ({
  data: { data: { id: NEW_TOKEN_ID, attributes: { token: ISSUED_TOKEN } } }
});

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const expectNoSecrets = (value: string) => {
  expect(value).not.toContain(ISSUED_TOKEN);
  expect(value).not.toContain(API_TOKEN);
  expect(value).not.toContain(OLD_TOKEN);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  postMock.mockResolvedValue(issuedTokenResponse());
  deleteMock.mockResolvedValue({ data: {} });
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("issueCredentials", () => {
  it("creates a team token and maps the id and token", async () => {
    const callback = vi.fn(async (credentials) => credentials);

    const result = await build().issueCredentials(callback as any);

    expect(postMock).toHaveBeenCalledTimes(1);
    expect(postMock).toHaveBeenCalledWith(
      createUrl,
      {
        data: {
          type: "authentication-tokens",
          attributes: {
            description: `prefix-infisical-${NOW.getTime()}`,
            "expired-at": EXPIRED_AT
          }
        }
      },
      {
        headers: {
          Authorization: `Bearer ${API_TOKEN}`,
          "Content-Type": "application/vnd.api+json"
        },
        "axios-retry": { retries: 0 }
      }
    );
    expect(result).toEqual({ tokenId: NEW_TOKEN_ID, token: ISSUED_TOKEN });
    expect(callback).toHaveBeenCalledWith({ tokenId: NEW_TOKEN_ID, token: ISSUED_TOKEN });
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it("omits a blank description prefix", async () => {
    await build("   ").issueCredentials(vi.fn(async () => undefined) as any);

    expect(postMock.mock.calls[0][1].data.attributes.description).toBe(`infisical-${NOW.getTime()}`);
  });

  it("includes the permission hint when creation is forbidden", async () => {
    postMock.mockRejectedValue(axiosError(403, `denied for ${API_TOKEN}`));

    await expect(build().issueCredentials(vi.fn() as any)).rejects.toThrow(/Manage teams/);

    try {
      await build().issueCredentials(vi.fn() as any);
    } catch (error) {
      const message = messageOf(error);
      expect(message).toContain("organization owner");
      expect(message).toContain("Manage teams");
      expectNoSecrets(message);
    }
  });

  it("includes the permission hint when the team is hidden", async () => {
    postMock.mockRejectedValue(axiosError(404, "Not Found"));

    await expect(build().issueCredentials(vi.fn() as any)).rejects.toThrow(/Manage teams/);
  });
  it("deletes a created token whose value is missing from the response", async () => {
    postMock.mockResolvedValue({ data: { data: { id: NEW_TOKEN_ID, attributes: {} } } });
    const callback = vi.fn();

    await expect(build().issueCredentials(callback as any)).rejects.toThrow(/did not return a team token/);

    expect(deleteMock).toHaveBeenCalledTimes(1);
    expect(deleteMock).toHaveBeenCalledWith(deleteUrl(NEW_TOKEN_ID), expect.any(Object));
    expect(callback).not.toHaveBeenCalled();
  });

  it("names the token id for manual cleanup when deleting a token with a missing value fails", async () => {
    postMock.mockResolvedValue({ data: { data: { id: NEW_TOKEN_ID, attributes: {} } } });
    deleteMock.mockRejectedValue(axiosError(500, `provider echoed ${API_TOKEN}`));

    try {
      await build().issueCredentials(vi.fn() as any);
      throw new Error("expected issueCredentials to throw");
    } catch (error) {
      const message = messageOf(error);
      expect(message).toContain(NEW_TOKEN_ID);
      expect(message).toContain("removed manually");
      expectNoSecrets(message);
    }
  });

  it("does not call delete when the response has no token id", async () => {
    postMock.mockResolvedValue({ data: { data: { attributes: { token: ISSUED_TOKEN } } } });

    await expect(build().issueCredentials(vi.fn() as any)).rejects.toThrow(/did not return a team token/);

    expect(deleteMock).not.toHaveBeenCalled();
  });
});

describe("revokeCredentials", () => {
  it("revokes the inactive token before the active one and treats 404 as already revoked", async () => {
    const deleted: string[] = [];
    deleteMock.mockImplementation(async (url: string) => {
      deleted.push(url);
      if (url.includes(INACTIVE_TOKEN_ID)) throw axiosError(404, "already gone");
      return { data: {} };
    });
    const callback = vi.fn(async () => undefined);

    await build().revokeCredentials(
      [
        { tokenId: ACTIVE_TOKEN_ID, token: OLD_TOKEN },
        { tokenId: INACTIVE_TOKEN_ID, token: ISSUED_TOKEN }
      ] as any,
      callback as any
    );

    expect(deleted).toEqual([deleteUrl(INACTIVE_TOKEN_ID), deleteUrl(ACTIVE_TOKEN_ID)]);
    expect(callback).toHaveBeenCalledOnce();
  });
});

describe("rotateCredentials", () => {
  it("issues a new token and revokes the inactive one before storing it", async () => {
    const order: string[] = [];
    postMock.mockImplementation(async () => {
      order.push("post");
      return issuedTokenResponse();
    });
    deleteMock.mockImplementation(async (url: string) => {
      order.push(url);
      return { data: {} };
    });
    let revokedBeforeCallback = false;
    const callback = vi.fn(async (credentials) => {
      revokedBeforeCallback = deleteMock.mock.calls.some(([url]) => String(url).includes(INACTIVE_TOKEN_ID));
      return credentials;
    });

    const result = await build().rotateCredentials(
      { tokenId: INACTIVE_TOKEN_ID, token: OLD_TOKEN } as any,
      callback as any,
      { tokenId: ACTIVE_TOKEN_ID, token: "atlasv1.active-token-value" } as any
    );

    expect(order).toEqual(["post", deleteUrl(INACTIVE_TOKEN_ID)]);
    expect(revokedBeforeCallback).toBe(true);
    expect(result).toEqual({ tokenId: NEW_TOKEN_ID, token: ISSUED_TOKEN });
    expect(callback).toHaveBeenCalledWith({ tokenId: NEW_TOKEN_ID, token: ISSUED_TOKEN });
  });

  it("still stores the new token when the inactive token is already revoked", async () => {
    deleteMock.mockRejectedValue(axiosError(404, "already gone"));
    const callback = vi.fn(async (credentials) => credentials);

    await build().rotateCredentials(
      { tokenId: INACTIVE_TOKEN_ID, token: OLD_TOKEN } as any,
      callback as any,
      {} as any
    );

    expect(callback).toHaveBeenCalledOnce();
    expect(deleteMock).toHaveBeenCalledTimes(1);
  });

  it("does not store the new token when revoking the inactive token fails, and deletes the new token", async () => {
    deleteMock.mockImplementation(async (url: string) => {
      if (url.includes(INACTIVE_TOKEN_ID)) throw axiosError(500, `cannot delete ${ISSUED_TOKEN}`);
      return { data: {} };
    });
    const callback = vi.fn();

    await expect(
      build().rotateCredentials({ tokenId: INACTIVE_TOKEN_ID, token: OLD_TOKEN } as any, callback as any, {} as any)
    ).rejects.toThrow(Error);

    expect(callback).not.toHaveBeenCalled();
    expect(deleteMock).toHaveBeenCalledWith(deleteUrl(NEW_TOKEN_ID), expect.any(Object));
  });
});

describe("secret redaction", () => {
  it("removes the issued token and the connection token when storing credentials fails", async () => {
    const callback = vi.fn(async () => {
      throw new Error(`failed to store ${ISSUED_TOKEN} with ${API_TOKEN}`);
    });

    try {
      await build().issueCredentials(callback as any);
      throw new Error("expected issueCredentials to throw");
    } catch (error) {
      expectNoSecrets(messageOf(error));
    }

    expect(deleteMock).toHaveBeenCalledWith(deleteUrl(NEW_TOKEN_ID), expect.any(Object));
  });

  it("removes secrets from a failed cleanup and names the token id that still needs to be removed", async () => {
    deleteMock.mockImplementation(async () => {
      throw axiosError(500, `provider echoed ${ISSUED_TOKEN} and ${API_TOKEN} and ${OLD_TOKEN}`);
    });

    try {
      await build().rotateCredentials(
        { tokenId: INACTIVE_TOKEN_ID, token: OLD_TOKEN } as any,
        vi.fn() as any,
        {} as any
      );
      throw new Error("expected rotateCredentials to throw");
    } catch (error) {
      const message = messageOf(error);
      expectNoSecrets(message);
      expect(message).toContain(NEW_TOKEN_ID);
      expect(message).toContain("removed manually");
    }

    const logged = (logger.error as any).mock.calls.map((call: unknown[]) => call.join(" ")).join("\n");
    expect(logged).toContain("rotation-1");
    expect(logged).toContain(NEW_TOKEN_ID);
    expectNoSecrets(logged);
  });
});

describe("getSecretsPayload", () => {
  it("maps the token id and token onto the configured secret names", () => {
    expect(build().getSecretsPayload({ tokenId: "at-1", token: ISSUED_TOKEN } as any)).toEqual([
      { key: "HCP_TERRAFORM_TEAM_TOKEN_ID", value: "at-1" },
      { key: "HCP_TERRAFORM_TEAM_TOKEN", value: ISSUED_TOKEN }
    ]);
  });
});
