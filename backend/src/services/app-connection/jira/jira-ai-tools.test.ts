import { AxiosError, AxiosResponse } from "axios";

import { BadRequestError } from "@app/lib/errors";

import { buildAppConnectionAiTools } from "../app-connection-ai-tools";
import { AppConnection } from "../app-connection-enums";
import { TAppConnection } from "../app-connection-types";
import { getJiraDescriptionText, JIRA_AI_TOOLS } from "./jira-ai-tools";
import { getJiraIssue, searchJiraIssues } from "./jira-connection-fns";
import { TJiraConnection } from "./jira-connection-types";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("./jira-connection-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./jira-connection-fns")>()),
  getJiraIssue: vi.fn(),
  searchJiraIssues: vi.fn()
}));

const conn = {
  id: "jira-1",
  name: "jira-cloud",
  app: AppConnection.Jira,
  credentials: { instanceUrl: "https://acme.atlassian.net" }
} as unknown as TJiraConnection;

describe("getJiraDescriptionText", () => {
  test("flattens Atlassian Document Format", () => {
    const adf = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Rotate the " },
            { type: "text", text: "db key" }
          ]
        },
        { type: "paragraph", content: [{ type: "text", text: "Second line" }] }
      ]
    };
    expect(getJiraDescriptionText(adf)).toBe("Rotate the db key\nSecond line");
  });

  test("keeps Data Center plain text and truncates long descriptions", () => {
    expect(getJiraDescriptionText("plain")).toBe("plain");
    expect(getJiraDescriptionText("x".repeat(3000))).toHaveLength(2000 + "... (truncated)".length);
    expect(getJiraDescriptionText(null)).toBe("");
  });

  describe("nodes that keep their value in attrs", () => {
    const toDoc = (...content: unknown[]) => ({ type: "doc", version: 1, content });

    test("renders the reproduction from #9917", () => {
      const adf = toDoc(
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Approver: " },
            { type: "mention", attrs: { id: "5b10ac8d", text: "@Jane Doe" } }
          ]
        },
        {
          type: "paragraph",
          content: [
            { type: "text", text: "PR: " },
            { type: "inlineCard", attrs: { url: "https://github.com/acme/api/pull/42" } }
          ]
        },
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Window: " },
            { type: "date", attrs: { timestamp: "1767225600000" } }
          ]
        },
        {
          type: "paragraph",
          content: [
            { type: "text", text: "CAB: " },
            { type: "status", attrs: { text: "APPROVED", color: "green" } },
            { type: "emoji", attrs: { shortName: ":white_check_mark:", text: "✅" } }
          ]
        },
        { type: "blockCard", attrs: { url: "https://runbooks.acme.com/rotate" } }
      );

      expect(getJiraDescriptionText(adf)).toBe(
        [
          "Approver: @Jane Doe",
          "PR: https://github.com/acme/api/pull/42",
          "Window: 2026-01-01",
          "CAB: APPROVED ✅",
          "https://runbooks.acme.com/rotate"
        ].join("\n")
      );
    });

    test.each([
      [{ type: "mention", attrs: { id: "5b10ac8d", text: "@Jane Doe" } }, "@Jane Doe"],
      [{ type: "status", attrs: { text: "APPROVED", color: "green" } }, "APPROVED"],
      [{ type: "emoji", attrs: { shortName: ":white_check_mark:", text: "✅" } }, "✅"],
      [{ type: "emoji", attrs: { shortName: ":rocket:" } }, ":rocket:"],
      [
        { type: "inlineCard", attrs: { url: "https://github.com/acme/api/pull/42" } },
        "https://github.com/acme/api/pull/42"
      ],
      [{ type: "date", attrs: { timestamp: 1767225600000 } }, "2026-01-01"],
      [{ type: "date", attrs: { timestamp: "1767225600000" } }, "2026-01-01"],
      [{ type: "media", attrs: { alt: "diagram.png" } }, "diagram.png"],
      [
        { type: "mediaInline", attrs: { url: "https://acme.atlassian.net/file.png" } },
        "https://acme.atlassian.net/file.png"
      ],
      [{ type: "placeholder", attrs: { text: "Add a description" } }, "Add a description"],
      [{ type: "mention" }, ""],
      [{ type: "mention", attrs: { text: null } }, ""],
      [{ type: "date", attrs: { timestamp: "soon" } }, ""],
      [{ type: "date" }, ""]
    ])("renders %o as %j", (node, expected) => {
      expect(getJiraDescriptionText(toDoc({ type: "paragraph", content: [node] }))).toBe(expected);
    });

    test("separates adjacent inline nodes", () => {
      const adf = toDoc({
        type: "paragraph",
        content: [
          { type: "mention", attrs: { text: "@Jane Doe" } },
          { type: "status", attrs: { text: "APPROVED" } },
          { type: "emoji", attrs: { shortName: ":rocket:" } },
          { type: "inlineCard", attrs: { url: "https://github.com/acme/api/pull/42" } }
        ]
      });

      expect(getJiraDescriptionText(adf)).toBe("@Jane Doe APPROVED :rocket: https://github.com/acme/api/pull/42");
    });

    test("does not pad adjacent inline nodes that render empty text", () => {
      const adf = toDoc({
        type: "paragraph",
        content: [
          { type: "date", attrs: { timestamp: "soon" } },
          { type: "status", attrs: { text: "APPROVED" } },
          { type: "date" },
          { type: "emoji", attrs: { shortName: ":rocket:" } }
        ]
      });

      expect(getJiraDescriptionText(adf)).toBe("APPROVED :rocket:");
    });

    test("renders block cards on their own line", () => {
      const adf = toDoc(
        { type: "paragraph", content: [{ type: "text", text: "Before" }] },
        { type: "blockCard", attrs: { url: "https://runbooks.acme.com/rotate" } },
        { type: "blockCard", attrs: { url: "https://runbooks.acme.com/rollback" } },
        { type: "embedCard", attrs: { url: "https://acme.atlassian.net/wiki/runbook" } },
        { type: "paragraph", content: [{ type: "text", text: "After" }] }
      );

      expect(getJiraDescriptionText(adf)).toBe(
        [
          "Before",
          "https://runbooks.acme.com/rotate",
          "https://runbooks.acme.com/rollback",
          "https://acme.atlassian.net/wiki/runbook",
          "After"
        ].join("\n")
      );
    });

    test("renders mentions, links and statuses nested in lists and tables", () => {
      const adf = toDoc(
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [
                    {
                      type: "paragraph",
                      content: [
                        { type: "text", text: "Owner" },
                        { type: "mention", attrs: { text: "@Jane Doe" } }
                      ]
                    }
                  ]
                }
              ]
            }
          ]
        },
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [
                    { type: "text", text: "PR " },
                    { type: "inlineCard", attrs: { url: "https://github.com/acme/api/pull/42" } }
                  ]
                }
              ]
            },
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [
                    { type: "text", text: "CAB " },
                    { type: "status", attrs: { text: "APPROVED" } },
                    { type: "text", text: " " },
                    { type: "emoji", attrs: { shortName: ":white_check_mark:" } }
                  ]
                }
              ]
            }
          ]
        }
      );

      const text = getJiraDescriptionText(adf);
      expect(text).toContain("Owner@Jane Doe");
      expect(text).toContain("PR https://github.com/acme/api/pull/42");
      expect(text).toContain("CAB APPROVED :white_check_mark:");
    });

    test("keeps children of unknown containers and hard breaks", () => {
      const adf = toDoc(
        {
          type: "panel",
          attrs: { panelType: "warning" },
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: "line one" }, { type: "hardBreak" }, { type: "text", text: "line two" }]
            }
          ]
        },
        {
          type: "expand",
          attrs: { title: "Details" },
          content: [{ type: "paragraph", content: [{ type: "text", text: "inner" }] }]
        }
      );

      expect(getJiraDescriptionText(adf)).toBe("line one\nline two\ninner");
    });
  });
});

describe("JIRA_AI_TOOLS", () => {
  test("get_ticket trims the issue to what the model needs", async () => {
    vi.mocked(getJiraIssue).mockResolvedValue({
      id: "1",
      key: "INC-1",
      fields: {
        summary: "DB outage",
        status: { id: "1", name: "In Progress" },
        assignee: { displayName: "Dev", emailAddress: "dev@acme.com", accountId: "abc" },
        description: "Primary is down"
      }
    });

    const { result, summary } = await JIRA_AI_TOOLS.get_ticket.run(conn, { key: "INC-1" }, {});

    expect(summary).toBe("Read INC-1 (In Progress, assigned to Dev)");
    expect(result).toMatchObject({
      key: "INC-1",
      summary: "DB outage",
      status: "In Progress",
      assignee: { accountId: "abc", displayName: "Dev", email: "dev@acme.com" },
      description: "Primary is down"
    });
  });

  test("get_ticket renders a Jira Cloud ADF description", async () => {
    vi.mocked(getJiraIssue).mockResolvedValue({
      id: "2",
      key: "INC-2",
      fields: {
        summary: "Rotate the db key",
        description: {
          type: "doc",
          version: 1,
          content: [
            {
              type: "paragraph",
              content: [
                { type: "text", text: "Approver: " },
                { type: "mention", attrs: { id: "5b10ac8d", text: "@Jane Doe" } }
              ]
            },
            {
              type: "paragraph",
              content: [
                { type: "text", text: "PR: " },
                { type: "inlineCard", attrs: { url: "https://github.com/acme/api/pull/42" } }
              ]
            }
          ]
        }
      }
    });

    const { result } = await JIRA_AI_TOOLS.get_ticket.run(conn, { key: "INC-2" }, {});

    expect(result).toMatchObject({
      description: "Approver: @Jane Doe\nPR: https://github.com/acme/api/pull/42"
    });
  });

  test("get_ticket explains a missing ticket", async () => {
    vi.mocked(getJiraIssue).mockRejectedValue(
      new AxiosError("nope", "404", undefined, undefined, { status: 404, data: {} } as AxiosResponse)
    );

    await expect(JIRA_AI_TOOLS.get_ticket.run(conn, { key: "INC-9" }, {})).rejects.toThrow(
      new BadRequestError({ message: "INC-9 doesn't exist, or the Jira connection can't see it" })
    );
  });

  test("search_tickets reports when more tickets matched", async () => {
    vi.mocked(searchJiraIssues).mockResolvedValue({
      issues: [{ id: "1", key: "INC-1", fields: { summary: "DB outage" } }],
      hasMore: true
    });

    const { result, summary } = await JIRA_AI_TOOLS.search_tickets.run(conn, { jql: "project = INC" }, {});

    expect(summary).toBe("Found 1+ ticket");
    expect(result).toMatchObject({ issues: [{ key: "INC-1", summary: "DB outage" }], hasMore: true });
  });
});

describe("buildAppConnectionAiTools", () => {
  test("names tools per connection and validates the model's input", async () => {
    const second = { ...conn, id: "jira-2", name: "jira-dc" } as unknown as TAppConnection;
    const tools = buildAppConnectionAiTools([conn as unknown as TAppConnection, second], {});

    expect(tools.map((tool) => tool.name)).toEqual([
      "jira_get_ticket",
      "jira_get_ticket_approvals",
      "jira_find_user_by_email",
      "jira_search_tickets",
      "jira2_get_ticket",
      "jira2_get_ticket_approvals",
      "jira2_find_user_by_email",
      "jira2_search_tickets"
    ]);
    expect(tools[4].description).toContain("'jira-dc'");
    expect(tools[0].inputSchema).toMatchObject({ type: "object", required: ["key"] });
    expect(tools[0].inputSchema).not.toHaveProperty("$schema");

    await expect(tools[0].run({ key: "not a key" })).rejects.toThrow("Expected a Jira issue key like PAY-123");
  });
});
