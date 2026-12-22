import { useQueries, useQuery, UseQueryOptions } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";

import {
  ProjectTemplateV2LinkStatus,
  TListProjectTemplatesV2DTO,
  TListProjectTemplatesV2Response,
  TProjectTemplateLink,
  TProjectTemplateV2,
  TProjectTemplateV2ApplyPreview,
  TProjectTemplateV2LinkedProject,
  TProjectTemplateV2Response
} from "./types";

export const projectTemplateV2Keys = {
  all: ["project-template-v2"] as const,
  list: (params: TListProjectTemplatesV2DTO = {}) =>
    [...projectTemplateV2Keys.all, "list", params] as const,
  byId: (templateId: string) => [...projectTemplateV2Keys.all, "by-id", templateId] as const,
  link: (projectId: string) => [...projectTemplateV2Keys.all, "link", projectId] as const,
  projects: (templateId: string) => [...projectTemplateV2Keys.all, "projects", templateId] as const,
  applyPreview: (templateId: string, revision: number) =>
    [...projectTemplateV2Keys.all, "apply-preview", templateId, revision] as const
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

// Every linked project, paged through, with the outcome of the latest apply. Polled while an apply is still reaching
// projects, so their statuses update without a reload. isApplying says which projects that is; pending ones by
// default.
export const useGetProjectTemplateV2Projects = (
  templateId: string,
  {
    isApplying = (project) => project.status === ProjectTemplateV2LinkStatus.Pending,
    ...options
  }: { enabled?: boolean; isApplying?: (project: TProjectTemplateV2LinkedProject) => boolean } = {}
) =>
  useQuery({
    queryKey: projectTemplateV2Keys.projects(templateId),
    queryFn: async () => {
      const projects: TProjectTemplateV2LinkedProject[] = [];
      let totalCount = 0;
      do {
        // eslint-disable-next-line no-await-in-loop
        const { data } = await apiRequest.get<{
          projects: TProjectTemplateV2LinkedProject[];
          totalCount: number;
        }>(`/api/v2/project-templates/${templateId}/projects`, {
          params: { offset: projects.length, limit: LIST_PAGE_SIZE }
        });
        totalCount = data.totalCount;
        projects.push(...data.projects);
        if (!data.projects.length) break;
      } while (projects.length < totalCount);
      return projects;
    },
    refetchInterval: (query) => (query.state.data?.some(isApplying) ? 3000 : false),
    ...options
  });

// Changes nothing: what applying this revision would do in each linked project.
export const useGetProjectTemplateV2ApplyPreview = (
  templateId: string,
  revision: number,
  options?: { enabled?: boolean }
) =>
  useQuery({
    queryKey: projectTemplateV2Keys.applyPreview(templateId, revision),
    queryFn: async () => {
      const { data } = await apiRequest.post<{ applyPreview: TProjectTemplateV2ApplyPreview }>(
        `/api/v2/project-templates/${templateId}/apply/${revision}/preview`
      );
      return data.applyPreview;
    },
    staleTime: 0,
    ...options
  });
