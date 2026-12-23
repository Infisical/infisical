import { afterEach, describe, expect, it, vi } from "vitest";

const { getMock } = vi.hoisted(() => ({
  getMock: vi.fn(),
}));

vi.mock("@app/lib/config/request", () => ({
  request: {
    get: getMock,
  },
}));

vi.mock("@app/lib/logger", () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

// eslint-disable-next-line import/first
import { logger } from "@app/lib/logger";
// eslint-disable-next-line import/first
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

// eslint-disable-next-line import/first
import { TerraformCloudClient, TERRAFORM_CLOUD_MAX_PAGES } from "./client";
// eslint-disable-next-line import/first
import { TTerraformCloudConnection } from "../../models/providers/terraform-cloud/terraform-cloud-connection-types";

const connection = {
  credentials: { apiToken: "atlasv1.connection-api-token" },
} as unknown as TTerraformCloudConnection;
const teamsUrl = `${IntegrationUrls.TERRAFORM_CLOUD_API_URL}/api/v2/organizations/acme/teams`;

const page = (id: string, next?: string) => ({
  data: {
    data: [{ id, attributes: { name: id } }],
    links: next ? { next } : {},
  },
});

describe("HCP Terraform pagination", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("follows links.next until it is absent", async () => {
    getMock
      .mockResolvedValueOnce(page("team-1", `${teamsUrl}?page[number]=2`))
      .mockResolvedValueOnce(page("team-2"));

    const teams = await new TerraformCloudClient(connection).listTeams("acme");

    expect(teams).toEqual([
      { id: "team-1", name: "team-1" },
      { id: "team-2", name: "team-2" },
    ]);
    expect(getMock).toHaveBeenCalledTimes(2);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each([
    { count: 1001, reportedPages: 1 },
    { count: 5001, reportedPages: 51 },
    { count: 5001, reportedPages: undefined },
  ])(
    "lists $count teams with total-pages=$reportedPages",
    async ({ count, reportedPages }) => {
      const lastPage = Math.ceil(count / 100);
      getMock.mockImplementation(async (url: string) => {
        const n = Number(new URL(url).searchParams.get("cursor") ?? 1);
        expect(url).toBe(
          n === 1
            ? `${teamsUrl}?page%5Bsize%5D=100`
            : `${teamsUrl}?cursor=${n}`,
        );
        return {
          data: {
            data: Array.from({ length: n === lastPage ? 1 : 100 }, (_, i) => ({
              id: String((n - 1) * 100 + i + 1),
              attributes: { name: "team" },
            })),
            links: {
              next: n < lastPage ? `${teamsUrl}?cursor=${n + 1}` : null,
            },
            meta: { pagination: { "total-pages": reportedPages } },
          },
        };
      });
      const teams = await new TerraformCloudClient(connection).listTeams(
        "acme",
      );
      expect(teams).toHaveLength(count);
      expect(teams[count - 1].id).toBe(String(count));
      expect(logger.warn).not.toHaveBeenCalled();
    },
  );

  it("paginates legacy secret-sync organization resources", async () => {
    const orgs = `${IntegrationUrls.TERRAFORM_CLOUD_API_URL}/api/v2/organizations`;
    const responses = new Map<string, ReturnType<typeof page>>(
      [orgs, `${orgs}/acme/workspaces`, `${orgs}/acme/varsets`].flatMap(
        (url) =>
          [
            [
              `${url}?page%5Bsize%5D=100`,
              url === orgs ? page("acme") : page("first", `${url}?cursor=last`),
            ],
            [`${url}?cursor=last`, page("last")],
          ] as const,
      ),
    );
    getMock.mockImplementation(async (url: string) => responses.get(url));
    const [org] = await new TerraformCloudClient(
      connection,
    ).listOrganizations();
    expect(org.workspaces.map(({ id }) => id)).toEqual(["first", "last"]);
    expect(org.variableSets.map(({ id }) => id)).toEqual(["first", "last"]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("stops at the page cap and logs that results were cut off", async () => {
    getMock.mockImplementation(async (url: string) => {
      const pageNumber = Number(
        new URL(url).searchParams.get("page[number]") ?? 1,
      );
      return page(
        `team-${pageNumber}`,
        `${teamsUrl}?page[number]=${pageNumber + 1}`,
      );
    });

    const teams = await new TerraformCloudClient(connection).listTeams("acme");

    expect(getMock).toHaveBeenCalledTimes(TERRAFORM_CLOUD_MAX_PAGES);
    expect(teams).toHaveLength(TERRAFORM_CLOUD_MAX_PAGES);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ pagesFetched: TERRAFORM_CLOUD_MAX_PAGES }),
      expect.stringContaining(`after ${TERRAFORM_CLOUD_MAX_PAGES} pages`),
    );
  });

  it("stops when links.next repeats a page it already fetched", async () => {
    const secondPageUrl = `${teamsUrl}?page[number]=2`;
    getMock
      .mockResolvedValueOnce(page("team-1", secondPageUrl))
      .mockResolvedValueOnce(page("team-2", `${teamsUrl}?page%5Bsize%5D=100`));

    const teams = await new TerraformCloudClient(connection).listTeams("acme");

    expect(getMock).toHaveBeenCalledTimes(2);
    expect(teams.map((team) => team.id)).toEqual(["team-1", "team-2"]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ pagesFetched: 2 }),
      expect.stringContaining("repeated next page link"),
    );
  });
});
