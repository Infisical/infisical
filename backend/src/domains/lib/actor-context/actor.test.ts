import { Actor } from "./actor";

describe("Actor.equals", () => {
  test("should match the same uuid sent in another case", () => {
    // Setup
    const id = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";

    // Action
    const matches = Actor.user(id.toUpperCase()).equals(Actor.user(id));

    // Assert
    expect(matches).toBe(true);
  });

  test("should not match another kind with the same id", () => {
    // Setup
    const id = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";

    // Action
    const matches = Actor.user(id).equals(Actor.identity(id));

    // Assert
    expect(matches).toBe(false);
  });
});
