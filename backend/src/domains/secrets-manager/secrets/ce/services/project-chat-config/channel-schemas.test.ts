import {
  microsoftTeamsChannelsResponseSchema,
  microsoftTeamsChannelsSchema,
  slackChannelsSchema
} from "./channel-schemas";

describe("channel schemas", () => {
  test("should refuse a Slack channel list longer than the bound", () => {
    // Setup
    const channels = "C".repeat(2049);

    // Action
    const result = slackChannelsSchema.safeParse(channels);

    // Assert
    expect(result.success).toBe(false);
  });

  test("should refuse a Microsoft Teams team or channel id longer than the bound", () => {
    // Setup
    const long = "x".repeat(257);

    // Action
    const longTeam = microsoftTeamsChannelsSchema.safeParse({ teamId: long, channelIds: ["c1"] });
    const longChannel = microsoftTeamsChannelsSchema.safeParse({ teamId: "t1", channelIds: [long] });

    // Assert
    expect(longTeam.success).toBe(false);
    expect(longChannel.success).toBe(false);
  });

  test("should still return stored Microsoft Teams ids longer than the bound", () => {
    // Setup
    const stored = { teamId: "x".repeat(300), channelIds: ["y".repeat(300)] };

    // Action
    const result = microsoftTeamsChannelsResponseSchema.parse(stored);

    // Assert
    expect(result).toEqual(stored);
  });
});
