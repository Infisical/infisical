import { describe, expect, test } from "vitest";

import { UserAgentType } from "@app/hooks/api/auditLogs/enums";
import type { TGeneratedAuditLogFilter } from "@app/hooks/api/auditLogs/types";

import { aiFilters } from "./ask-ai";

const answer = (refinesCurrentSearch: boolean): TGeneratedAuditLogFilter => ({
  filter: {
    eventType: [],
    actorType: null,
    actor: null,
    userAgentType: UserAgentType.CLI,
    environment: null,
    secretPath: null,
    secretKey: null,
    certificate: "api.example.com",
    startDate: null,
    endDate: null
  },
  actorName: null,
  relativeTimeRange: null,
  refinesCurrentSearch
});

const current = [
  { field: "class", values: ["secrets"] },
  { field: "project", values: ["project-1"] },
  { field: "source", values: [UserAgentType.WEB] }
];

describe("aiFilters", () => {
  test("a refinement keeps the current filters the AI can't set, and replaces the ones it answers", () => {
    expect(aiFilters(answer(true), current)).toEqual([
      { field: "class", values: ["secrets"] },
      { field: "project", values: ["project-1"] },
      { field: "source", values: [UserAgentType.CLI] },
      { field: "certificate", values: ["api.example.com"] }
    ]);
  });

  test("a new question replaces every current filter", () => {
    expect(aiFilters(answer(false), current)).toEqual([
      { field: "source", values: [UserAgentType.CLI] },
      { field: "certificate", values: ["api.example.com"] }
    ]);
  });

  test("a new question keeps the filters it was asked in", () => {
    expect(aiFilters(answer(false), current, ["project"])).toEqual([
      { field: "project", values: ["project-1"] },
      { field: "source", values: [UserAgentType.CLI] },
      { field: "certificate", values: ["api.example.com"] }
    ]);
  });
});
