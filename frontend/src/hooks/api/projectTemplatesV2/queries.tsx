import { useQueries, useQuery, UseQueryOptions } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";

import {
  TListProjectTemplatesV2DTO,
  TProjectTemplateLink,
  TListProjectTemplatesV2Response,
  TProjectTemplateV2,
  TProjectTemplateV2Response
} from "./types";

export const projectTemplateV2Keys = {
  all: ["project-template-v2"] as const,
  list: (params: TListProjectTemplatesV2DTO = {}) =>
    [...projectTemplateV2Keys.all, "list", params] as const,
  byId: (templateId: string) => [...projectTemplateV2Keys.all, "by-id", templateId] as const,
  link: (projectId: string) => [...projectTemplateV2Keys.all, "link", projectId] as const
};

const fetchProjectTemplatesV2 = async (params: TListProjectTemplatesV2DTO) => {
  const { data } = await apiRequest.get<TListProjectTemplatesV2Response>(
    "/api/v2/project-templates",
    { params }
  );

  return data;
};

const LIST_PAGE_SIZE = 100;

// The API returns at most 100 templates per page, and the lists search and page over the whole set.
export const fetchAllProjectTemplatesV2 = async (
  params: Omit<TListProjectTemplatesV2DTO, "offset" | "limit">
) => {
  const projectTemplates: TListProjectTemplatesV2Response["projectTemplates"] = [];
  let totalCount = 0;
  do {
    // eslint-disable-next-line no-await-in-loop
    const page = await fetchProjectTemplatesV2({
      ...params,
      offset: projectTemplates.length,
      limit: LIST_PAGE_SIZE
    });
    totalCount = page.totalCount;
    projectTemplates.push(...page.projectTemplates);
    if (!page.projectTemplates.length) break;
  } while (projectTemplates.length < totalCount);

  return { projectTemplates, totalCount };
};

export const useListProjectTemplatesV2 = (
  params: Omit<TListProjectTemplatesV2DTO, "offset" | "limit"> = {},
  options?: Omit<
    UseQueryOptions<
      TListProjectTemplatesV2Response,
      unknown,
      TListProjectTemplatesV2Response,
      ReturnType<typeof projectTemplateV2Keys.list>
    >,
    "queryKey" | "queryFn"
  >
) => {
  return useQuery({
    queryKey: projectTemplateV2Keys.list(params),
    queryFn: () => fetchAllProjectTemplatesV2(params),
    ...options
  });
};

export const useGetProjectTemplateV2ById = (
  templateId: string,
  options?: Omit<
    UseQueryOptions<
      TProjectTemplateV2,
      unknown,
      TProjectTemplateV2,
      ReturnType<typeof projectTemplateV2Keys.byId>
    >,
    "queryKey" | "queryFn"
  >
) => {
  return useQuery({
    queryKey: projectTemplateV2Keys.byId(templateId),
    queryFn: async () => {
      const { data } = await apiRequest.get<TProjectTemplateV2Response>(
        `/api/v2/project-templates/${templateId}`
      );

      return data.projectTemplate;
    },
    ...options
  });
};

const fetchProjectTemplateLink = async (projectId: string) => {
  const { data } = await apiRequest.get<{ templateLink: TProjectTemplateLink | null }>(
    `/api/v2/projects/${projectId}/template-link`
  );
  return data.templateLink;
};

// The template links of several projects at once, keyed by project ID; a project still loading has no key yet.
export const useGetProjectTemplateLinks = (projectIds: string[]) =>
  useQueries({
    queries: projectIds.map((projectId) => ({
      queryKey: projectTemplateV2Keys.link(projectId),
      queryFn: () => fetchProjectTemplateLink(projectId)
    })),
    combine: (results) => ({
      data: Object.fromEntries(
        results.flatMap((result, index) =>
          result.data === undefined ? [] : [[projectIds[index], result.data]]
        )
      ) as Record<string, TProjectTemplateLink | null>,
      isPending: results.some((result) => result.isPending),
      error: results.find((result) => result.error)?.error ?? null
    })
  });

export const useGetProjectTemplateLink = (
  projectId: string,
  options?: Omit<
    UseQueryOptions<
      TProjectTemplateLink | null,
      unknown,
      TProjectTemplateLink | null,
      ReturnType<typeof projectTemplateV2Keys.link>
    >,
    "queryKey" | "queryFn"
  >
) => {
  return useQuery({
    queryKey: projectTemplateV2Keys.link(projectId),
    queryFn: () => fetchProjectTemplateLink(projectId),
    ...options,
    enabled: Boolean(projectId) && (options?.enabled ?? true)
  });
};
