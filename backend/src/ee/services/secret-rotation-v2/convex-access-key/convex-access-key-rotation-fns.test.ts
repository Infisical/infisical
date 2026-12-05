import { beforeEach, describe, expect, it, vi } from "vitest";

import { BadRequestError } from "@app/lib/errors";
import { ConvexConnectionMethod } from "@app/services/app-connection/convex/convex-connection-enums";

const { postMock, blockMock } = vi.hoisted(() => ({
  postMock: vi.fn<(url: string, body?: unknown, config?: unknown) => Promise<unknown>>(),
  blockMock: vi.fn<(url: string) => Promise<void>>()
}));

vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({}) }));
vi.mock("@app/lib/config/request", () => ({ request: { get: vi.fn(), post: postMock } }));
vi.mock("@app/lib/validator", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  blockLocalAndPrivateIpAddresses: blockMock
}));
vi.mock("@app/lib/logger", () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

// eslint-disable-next-line import/first
import { convexAccessKeyRotationFactory } from "./convex-access-key-rotation-fns";
// eslint-disable-next-line import/first
import { TConvexAccessKeyRotationWithConnection } from "./convex-access-key-rotation-types";

const UNUSED_DEPENDENCIES = [{}, {}, {}, {}, {}, {}] as unknown as [
  Parameters<typeof convexAccessKeyRotationFactory>[1],
  Parameters<typeof convexAccessKeyRotationFactory>[2],
  Parameters<typeof convexAccessKeyRotationFactory>[3],
  Parameters<typeof convexAccessKeyRotationFactory>[4],
  Parameters<typeof convexAccessKeyRotationFactory>[5],
  Parameters<typeof convexAccessKeyRotationFactory>[6]
];

const rotationWith = (connection: Record<string, unknown>) =>
  ({
    id: "rotation-id",
    connection: { name: "convex", ...connection },
    parameters: { namePrefix: "infisical" },
    secretsMapping: { accessKey: "CONVEX_ACCESS_KEY" }
  }) as unknown as TConvexAccessKeyRotationWithConnection;

describe("convexAccessKeyRotationFactory", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    postMock.mockResolvedValue({ data: { accessToken: "new-token" } });
  });

  it("creates the access key with the connection's personal access token", async () => {
    const factory = convexAccessKeyRotationFactory(
      rotationWith({ method: ConvexConnectionMethod.PersonalAccessToken, credentials: { accessToken: "pat-token" } }),
      ...UNUSED_DEPENDENCIES
    );

    await factory.issueCredentials(async (credentials) => credentials as never);

    expect(postMock).toHaveBeenCalledTimes(1);
    const [url, body, config] = postMock.mock.calls[0];
    expect(url).toBe("https://api.convex.dev/v1/create_personal_access_token");
    expect((body as { name: string }).name).toMatch(/^infisical-\d+$/);
    expect(config).toEqual({ headers: { Authorization: "Bearer pat-token", "Content-Type": "application/json" } });
  });

  it("refuses an admin key connection without calling Convex", async () => {
    const factory = convexAccessKeyRotationFactory(
      rotationWith({
        method: ConvexConnectionMethod.AdminKey,
        credentials: { deploymentUrl: "https://convex.example.com", adminKey: "my-app-prod|01a2b3c4" }
      }),
      ...UNUSED_DEPENDENCIES
    );

    const error = await factory
      .issueCredentials(async (credentials) => credentials as never)
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(BadRequestError);
    expect((error as Error).message).toBe(
      "Convex Access Key rotation needs a Convex connection that uses a personal access token. Connection 'convex' uses an admin key, which cannot create access keys."
    );
    expect(blockMock).not.toHaveBeenCalled();
    expect(postMock).not.toHaveBeenCalled();
  });
});
