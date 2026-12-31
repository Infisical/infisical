import { beforeEach, describe, expect, test, vi } from "vitest";

import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { GitHubRadarConnectionMethod } from "../../models/providers/github-radar/github-radar-connection-enums";
import { GitHubRadarClient } from "./client";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock("@app/lib/config/request", () => ({ request: { get } }));
vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => ({ SITE_URL: "https://infisical.example.com" })
}));

describe("GitHubRadarClient.validateCredentials", () => {
  beforeEach(() => {
    get.mockReset();
  });

  test("should exchange the OAuth code as the Radar app, not as another GitHub app of the instance", async () => {
    // Setup
    const instanceConfigService = new FakeInstanceConfigService({
      env: {
        INF_APP_CONNECTION_GITHUB_APP_CLIENT_ID: "github-client",
        INF_APP_CONNECTION_GITHUB_APP_CLIENT_SECRET: "github-secret",
        INF_APP_CONNECTION_GITHUB_IAC_APP_CLIENT_ID: "iac-client",
        INF_APP_CONNECTION_GITHUB_IAC_APP_CLIENT_SECRET: "iac-secret",
        INF_APP_CONNECTION_GITHUB_RADAR_APP_CLIENT_ID: "radar-client",
        INF_APP_CONNECTION_GITHUB_RADAR_APP_CLIENT_SECRET: "radar-secret"
      }
    });
    get
      .mockResolvedValueOnce({ data: { access_token: "user-token" } })
      .mockResolvedValueOnce({ data: { installations: [{ id: 100 }] } });

    // Action
    const credentials = await GitHubRadarClient.validateCredentials(
      {
        app: AppConnectionProvider.GitHubRadar,
        method: GitHubRadarConnectionMethod.App,
        credentials: { code: "oauth-code", installationId: "100" }
      },
      instanceConfigService
    );

    // Assert
    expect(credentials).toEqual({ installationId: "100" });
    expect(get.mock.calls[0]).toMatchObject([
      "https://github.com/login/oauth/access_token",
      { params: { client_id: "radar-client", client_secret: "radar-secret", code: "oauth-code" } }
    ]);
  });
});
