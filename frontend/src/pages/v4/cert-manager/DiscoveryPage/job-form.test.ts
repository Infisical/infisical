import { describe, expect, it } from "vitest";

import { unusableConnections, widenHint } from "./job-form";

const prod = { id: "c-prod", name: "prod-readonly" };
const staging = { id: "c-staging", name: "staging-readonly" };

describe("connections the editor can't use", () => {
  it("are the selected connections missing from the ones the editor may use", () => {
    expect(unusableConnections([prod, staging], [{ id: "c-staging" }])).toEqual([prod]);
  });

  it("name each one in the hint for widening the scan", () => {
    expect(widenHint([prod, staging], "Adding a region", "remove regions")).toBe(
      "Adding a region needs permission to use every connection on this job, and you can't use prod-readonly, staging-readonly. You can still remove regions."
    );
  });

  it("give no hint when the editor can use every connection", () => {
    expect(
      widenHint(
        unusableConnections([prod], [{ id: "c-prod" }]),
        "Adding a region",
        "remove regions"
      )
    ).toBeUndefined();
  });
});
