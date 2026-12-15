import { SecretsActivation } from "./secrets-activation";

const DAY = 24 * 60 * 60 * 1000;

describe("SecretsActivation.advance", () => {
  const start = new Date("2026-01-01T00:00:00Z");
  const at = (days: number) => new Date(start.getTime() + days * DAY);

  test("should reach the three-day stage three days after the first secret, once", () => {
    // Setup
    const activation = SecretsActivation.start({ userId: "user", orgId: "org" }, start);

    // Action
    const stages = [activation.advance(at(2)), activation.advance(at(3)), activation.advance(at(4))];

    // Assert
    expect(stages).toEqual([null, "THREE_DAYS", null]);
    expect(activation.times.returnedAfterThreeDaysAt).toEqual(at(3));
  });

  test("should reach the seven-day stage seven days after the three-day stage", () => {
    // Setup
    const activation = SecretsActivation.start({ userId: "user", orgId: "org" }, start);
    activation.advance(at(5));

    // Action
    const stages = [activation.advance(at(11)), activation.advance(at(12)), activation.advance(at(30))];

    // Assert
    expect(stages).toEqual([null, "SEVEN_DAYS", null]);
  });

  test("should stamp the first secret on a row that never got one", () => {
    // Setup
    const activation = SecretsActivation.restore({
      ...SecretsActivation.start({ userId: "user", orgId: "org" }, start).toJSON(),
      firstSecretCreatedAt: null
    });

    // Action
    const stage = activation.advance(at(1));

    // Assert
    expect(stage).toBe("FIRST_SECRET");
    expect(activation.times.firstSecretCreatedAt).toEqual(at(1));
  });
});
