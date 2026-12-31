import { SECRET_SCANNING_LOCK_IDS } from "./secret-scanning-locks";

describe("SECRET_SCANNING_LOCK_IDS", () => {
  test("should keep the advisory lock IDs the previous release takes", () => {
    // Setup
    const id = "6b7c5c0e-3b1f-4d39-9b47-1f0d6c3a2e10";

    // Action
    const lockIds = [SECRET_SCANNING_LOCK_IDS.findingLocations(id), SECRET_SCANNING_LOCK_IDS.findingValues(id)];

    // Assert
    expect(lockIds).toEqual([2023353390, 945304584]);
  });
});
