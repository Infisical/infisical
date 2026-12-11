import { AxiosError, AxiosHeaders } from "axios";

import {
  getLinearErrorMessage,
  getLinearIssue,
  getLinearIssueHistory,
  LinearGraphqlError,
  listLinearLabels,
  listLinearStatuses,
  listLinearUsers,
  validateLinearConnectionCredentials
} from "./linear-connection-fns";
import { TLinearConnectionConfig } from "./linear-connection-types";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
const { post } = vi.hoisted(() => ({
  post: vi.fn<(url: string, body: unknown, options?: { headers?: Record<string, string> }) => Promise<unknown>>()
}));
vi.mock("@app/lib/config/request", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/request")>()),
  request: { post }
}));
const config = { credentials: { apiKey: "lin_api_x" } } as TLinearConnectionConfig;

const axiosError = (status: number | null, data?: unknown, code?: string) => {
  const error = new AxiosError("Request failed", code);
  if (status) {
    error.response = { status, data, statusText: "", headers: {}, config: { headers: new AxiosHeaders() } };
  }
  return error;
};

const page = (field: string, names: string[], hasNextPage: boolean) => ({
  data: { data: { [field]: { nodes: names.map((name) => ({ name })), pageInfo: { hasNextPage, endCursor: "c" } } } }
});

beforeEach(() => {
  post.mockReset();
});

describe("validateLinearConnectionCredentials", () => {
  test("stores the workspace it read from Linear", async () => {
    post.mockResolvedValue({ data: { data: { viewer: { id: "u" }, organization: { id: "org-1", urlKey: "acme" } } } });

    await expect(validateLinearConnectionCredentials(config)).resolves.toEqual({
      apiKey: "lin_api_x",
      workspaceId: "org-1",
      workspaceUrlKey: "acme"
    });
  });

  test("sends a key pasted with a Bearer prefix without it", async () => {
    post.mockResolvedValue({ data: { data: { organization: { urlKey: "" } } } });

    const result = await validateLinearConnectionCredentials({
      credentials: { apiKey: "Bearer lin_api_x" }
    } as TLinearConnectionConfig);

    expect(post.mock.calls[0][2]?.headers).toMatchObject({ Authorization: "lin_api_x" });
    expect(result.workspaceUrlKey).toBeUndefined();
  });

  test("explains a key Linear rejects in a 400 with GraphQL errors", async () => {
    post.mockImplementation(async () => {
      throw axiosError(400, {
        errors: [{ message: "Authentication required", extensions: { code: "AUTHENTICATION_ERROR" } }]
      });
    });

    const caught = await validateLinearConnectionCredentials(config).catch((error: Error) => error);
    expect((caught as Error).message).toContain("Linear didn't accept this API key");
  });
});

describe("getLinearErrorMessage", () => {
  test("maps Linear's error codes and hides unmapped error text", () => {
    expect(getLinearErrorMessage(new LinearGraphqlError({ message: "x", extensions: { code: "FORBIDDEN" } }))).toBe(
      "The connection's Linear API key doesn't have permission for this"
    );
    expect(getLinearErrorMessage(new LinearGraphqlError({ message: "x", extensions: { code: "RATELIMITED" } }))).toBe(
      "Linear is rate limiting the connection's API key"
    );
    expect(
      getLinearErrorMessage(new LinearGraphqlError({ message: "internal stack", extensions: { code: "INTERNAL" } }))
    ).toBe("Linear returned an error (INTERNAL)");
  });

  test("maps transport failures", () => {
    expect(getLinearErrorMessage(axiosError(null, undefined, "ECONNABORTED"))).toBe(
      "Linear did not respond within 15 seconds"
    );
    expect(getLinearErrorMessage(axiosError(null, undefined, "ERR_CANCELED"))).toBe(
      "The check ran out of time before Linear answered"
    );
    expect(getLinearErrorMessage(axiosError(401))).toBe("Linear rejected the connection's API key");
    expect(getLinearErrorMessage(axiosError(503))).toBe("Linear responded with status 503");
    expect(getLinearErrorMessage(new Error("boom"))).toBe("Couldn't reach Linear");
  });
});

describe("getLinearIssue", () => {
  test("keeps the newest comments from both ends of the list", async () => {
    const comment = (id: string, day: number) => ({ id, body: id, createdAt: `2026-01-0${day}T00:00:00Z` });
    post.mockResolvedValue({
      data: {
        data: {
          issue: {
            id: "uuid-1",
            identifier: "ENG-1",
            commentsFirst: { nodes: [comment("a", 1), comment("b", 2)], pageInfo: { hasNextPage: true } },
            commentsLast: { nodes: [comment("d", 4), comment("c", 3)], pageInfo: { hasNextPage: true } }
          }
        }
      }
    });

    const issue = await getLinearIssue(config, "ENG-1", { commentCount: 2 });

    expect(issue.comments?.nodes.map(({ id }) => id)).toEqual(["d", "c"]);
    expect(issue.hasMoreComments).toBe(true);
    expect(issue).not.toHaveProperty("commentsFirst");
  });

  test("treats a missing issue as not found", async () => {
    post.mockResolvedValue({ data: { data: { issue: null } } });
    await expect(getLinearIssue(config, "ENG-1")).rejects.toThrow("Entity not found: Issue");
  });
});

describe("getLinearIssueHistory", () => {
  const entry = (id: string, day: number) => ({ id, createdAt: `2026-01-0${day}T00:00:00Z` });
  const history = (first: ReturnType<typeof entry>[], last: ReturnType<typeof entry>[], hasNextPage: boolean) => ({
    data: {
      data: {
        issue: {
          historyFirst: { nodes: first, pageInfo: { hasNextPage } },
          historyLast: { nodes: last, pageInfo: { hasNextPage } }
        }
      }
    }
  });

  test("merges overlapping ends newest first", async () => {
    post.mockResolvedValue(history([entry("a", 1), entry("b", 2)], [entry("b", 2), entry("c", 3)], true));
    await expect(getLinearIssueHistory(config, "uuid-1")).resolves.toEqual({
      entries: [entry("c", 3), entry("b", 2), entry("a", 1)],
      complete: true
    });
  });

  test("reads only the newer end when entries between the ends are missing", async () => {
    post.mockResolvedValue(history([entry("e", 5), entry("d", 4)], [entry("b", 2), entry("a", 1)], true));
    await expect(getLinearIssueHistory(config, "uuid-1")).resolves.toEqual({
      entries: [entry("e", 5), entry("d", 4)],
      complete: false
    });
  });
});

describe("option lists", () => {
  test("stop after four pages instead of failing", async () => {
    post.mockResolvedValue(page("issueLabels", ["Bug"], true));

    await expect(listLinearLabels(config)).resolves.toEqual(["Bug"]);
    expect(post).toHaveBeenCalledTimes(4);
    expect(post.mock.calls[0][1]).toMatchObject({ variables: { filter: { isGroup: { eq: false } } } });
  });

  test("statuses keep each team's ID and are filtered by uppercase team keys or by ID", async () => {
    const state = (id: string, name: string, key: string) => ({ id, name, team: { key } });
    post.mockResolvedValue({
      data: {
        data: {
          workflowStates: {
            nodes: [state("3", "Todo", "OPS"), state("1", "Done", "ENG"), state("2", "Todo", "ENG")],
            pageInfo: { hasNextPage: false }
          }
        }
      }
    });

    await expect(listLinearStatuses(config, { teamKeys: ["eng"] })).resolves.toEqual([
      state("1", "Done", "ENG"),
      state("2", "Todo", "ENG"),
      state("3", "Todo", "OPS")
    ]);
    expect(post.mock.calls[0][1]).toMatchObject({ variables: { filter: { team: { key: { in: ["ENG"] } } } } });

    await listLinearStatuses(config, { ids: ["1"], search: "ignored" });
    expect(post.mock.calls[1][1]).toMatchObject({ variables: { filter: { id: { in: ["1"] } } } });
  });

  test("users are searched by name or email and need a visible email", async () => {
    post.mockResolvedValue({
      data: { data: { users: { nodes: [{ name: "Lead", email: "lead@acme.com" }, { name: "Hidden" }] } } }
    });

    await expect(listLinearUsers(config, { search: "lea" })).resolves.toEqual([
      { name: "Lead", email: "lead@acme.com" }
    ]);
    expect(post.mock.calls[0][1]).toMatchObject({
      variables: {
        filter: {
          app: { eq: false },
          or: [{ name: { containsIgnoreCase: "lea" } }, expect.anything(), expect.anything()]
        }
      }
    });
  });
});
