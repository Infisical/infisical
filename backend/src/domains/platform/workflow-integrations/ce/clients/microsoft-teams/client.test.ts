import { ExternalSystemError } from "@app/domains/lib/errors";

import { MicrosoftTeamsClient } from "./client";

const httpRequest = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock("@app/lib/config/request", () => ({ request: httpRequest }));

const page = (value: unknown[], nextLink?: string) => ({
  data: nextLink ? { value, "@odata.nextLink": nextLink } : { value }
});

describe("MicrosoftTeamsClient Graph paging", () => {
  beforeEach(() => {
    httpRequest.get.mockReset();
  });

  it("should follow a next page link on graph.microsoft.com", async () => {
    httpRequest.get
      .mockResolvedValueOnce(page([{ id: "app-1", externalId: "other" }], "https://graph.microsoft.com/v1.0/next"))
      .mockResolvedValueOnce(page([{ id: "app-2", externalId: "bot-1" }]));

    const found = await new MicrosoftTeamsClient().findInstalledApp({ graphToken: "token", botId: "bot-1" });

    expect(found).toEqual({ internalAppId: "app-2" });
    expect(httpRequest.get).toHaveBeenLastCalledWith("https://graph.microsoft.com/v1.0/next", {
      headers: { Authorization: "Bearer token" }
    });
  });

  it.each(["https://attacker.example/v1.0/teams", "http://graph.microsoft.com/v1.0/teams", "not a url"])(
    "should refuse to send the Graph token to %s",
    async (nextLink) => {
      httpRequest.get.mockResolvedValueOnce(page([{ id: "team-1", displayName: "Team" }], nextLink));

      await expect(
        new MicrosoftTeamsClient().listTeamsWithChannels({ graphToken: "token", internalAppId: "app-1" })
      ).rejects.toBeInstanceOf(ExternalSystemError);
      expect(httpRequest.get).toHaveBeenCalledTimes(1);
    }
  );
});
