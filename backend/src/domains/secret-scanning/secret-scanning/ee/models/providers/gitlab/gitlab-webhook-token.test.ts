import { isGitLabWebhookTokenValid } from "./gitlab-webhook-token";

describe("isGitLabWebhookTokenValid", () => {
  test.each([
    { token: "token", expected: true },
    { token: "nekot", expected: false },
    { token: "token-longer", expected: false },
    { token: "", expected: false }
  ])("should be $expected when the hook sends '$token'", ({ token, expected }) => {
    expect(isGitLabWebhookTokenValid({ storedToken: "token", token })).toBe(expected);
  });
});
