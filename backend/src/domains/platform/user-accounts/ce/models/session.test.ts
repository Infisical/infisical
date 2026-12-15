import { randomUUID } from "node:crypto";

import { AuthTokenSessionsSchema } from "@app/db/schemas";

import { Session } from "./session";

const session = () =>
  Session.restore(
    AuthTokenSessionsSchema.parse({
      id: randomUUID(),
      userId: randomUUID(),
      ip: "127.0.0.1",
      userAgent: "cli",
      accessVersion: 2,
      refreshVersion: 5,
      lastUsed: new Date(),
      createdAt: new Date(),
      updatedAt: new Date()
    })
  );

describe("Session versions", () => {
  test("should accept only the current access version", () => {
    // Setup
    const current = session();

    // Action
    const results = [1, 2, 3].map((version) => current.acceptsAccessVersion(version));

    // Assert
    expect(results).toEqual([false, true, false]);
  });

  test("should treat only the current refresh version as current", () => {
    // Setup
    const current = session();

    // Action
    const results = [4, 5].map((version) => current.isCurrentRefreshVersion(version));

    // Assert
    expect(results).toEqual([false, true]);
  });
});
