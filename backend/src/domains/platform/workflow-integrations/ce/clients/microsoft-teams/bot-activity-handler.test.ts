import { TurnContext } from "botbuilder";

import { logger } from "@app/lib/logger";

import { BotActivityHandler } from "./bot-activity-handler";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

describe("BotActivityHandler.run", () => {
  test("should log the activity's type and tenant without the text a user sent the bot", async () => {
    // Setup
    const handler = new BotActivityHandler(async () => {});
    const context = {
      activity: {
        type: "message",
        text: "what is in the prod-db folder?",
        conversation: { id: "c1", tenantId: "tenant-1" },
        recipient: { id: "bot" },
        from: { id: "user" },
        channelId: "msteams"
      }
    } as unknown as TurnContext;

    // Action
    await handler.run(context).catch(() => {});

    // Assert
    const logged = JSON.stringify(vi.mocked(logger.info).mock.calls);
    expect(logged).toContain("type=message");
    expect(logged).toContain("tenantId=tenant-1");
    expect(logged).not.toContain("prod-db");
  });
});
