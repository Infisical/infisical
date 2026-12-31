import { RuleViolationError } from "@app/domains/lib/errors";

import { ScanConfig } from "./scan-config";

describe("ScanConfig.customContent", () => {
  test.each([
    { content: "title = 'rules'", expected: "title = 'rules'" },
    { content: "", expected: null },
    { content: null, expected: null }
  ])("should be $expected when the content is $content", ({ content, expected }) => {
    expect(ScanConfig.create({ projectId: "project-1", content }).customContent).toBe(expected);
  });
});

describe("ScanConfig.defaultFor", () => {
  test("should have no content when the project never saved a configuration", () => {
    expect(ScanConfig.defaultFor("project-1")).toEqual({ projectId: "project-1", content: null, updatedAt: null });
  });
});

describe("ScanConfig.unparsable", () => {
  test("should be a rule violation when the scanner can't read the content", () => {
    // Action
    const error = ScanConfig.unparsable();

    // Assert
    expect(error).toBeInstanceOf(RuleViolationError);
    expect(error.message).toBe("Unable to parse configuration: Check syntax and formatting.");
  });
});
