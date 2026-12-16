import { doesAudValueMatchJwtPolicy } from "./identity-jwt-auth-fns";

describe("doesAudValueMatchJwtPolicy", () => {
  test("matches a string audience", () => {
    expect(doesAudValueMatchJwtPolicy("my-app", "my-app")).toBe(true);
    expect(doesAudValueMatchJwtPolicy("my-app", "other-app")).toBe(false);
  });

  test("matches an array audience when one entry matches", () => {
    expect(doesAudValueMatchJwtPolicy(["my-app"], "my-app")).toBe(true);
    expect(doesAudValueMatchJwtPolicy(["other-app", "my-app"], "my-app")).toBe(true);
    expect(doesAudValueMatchJwtPolicy(["other-app"], "my-app")).toBe(false);
    expect(doesAudValueMatchJwtPolicy([], "my-app")).toBe(false);
  });

  test("matches glob patterns against each array entry", () => {
    expect(doesAudValueMatchJwtPolicy(["https://api.example.com"], "https://*.example.com")).toBe(true);
    expect(doesAudValueMatchJwtPolicy(["https://api.example.org"], "https://*.example.com")).toBe(false);
  });
});
