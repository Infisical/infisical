import { useQuery, UseQueryOptions } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";
import { isTemplateV2ApplyInFlight, TTemplateV2ApplyWatch } from "@app/helpers/projectTemplateV2";

import {
  TListProjectTemplatesV2DTO,
  TListProjectTemplatesV2Response,
  TListProjectTemplateV2LinkedProjectsResponse,
  TPreviewProjectTemplateV2ApplyDTO,
  TProjectTemplateV2,
  TProjectTemplateV2ApplyPreview,
  TProjectTemplateV2ManagedResource,
  TProjectTemplateV2Response
} from "./types";

export const projectTemplateV2Keys = {
  all: ["project-template-v2"] as const,
  list: (params: TListProjectTemplatesV2DTO = {}) =>
    [...projectTemplateV2Keys.all, "list", params] as const,
  byId: (templateId: string) => [...projectTemplateV2Keys.all, "by-id", templateId] as const,
  linkedProjects: (templateId: string, search?: string) =>
    [...projectTemplateV2Keys.byId(templateId), "linked-projects", { search }] as const,
  applyPreview: ({ templateId, revision }: TPreviewProjectTemplateV2ApplyDTO) =>
    [...projectTemplateV2Keys.byId(templateId), "apply-preview", revision] as const,
  managedResources: (projectId: string) =>
    [...projectTemplateV2Keys.all, "managed-resources", projectId] as const
};

// While a project is still applying, its status is re-read on this interval.
export const PROJECT_TEMPLATE_V2_APPLY_POLL_MS = 3000;

export const fetchProjectTemplatesV2 = async (params: TListProjectTemplatesV2DTO) => {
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

const fetchAllLinkedProjects = async (templateId: string, search?: string) => {
  const projects: TListProjectTemplateV2LinkedProjectsResponse["projects"] = [];
  let totalCount = 0;
  do {
    // eslint-disable-next-line no-await-in-loop
    const { data } = await apiRequest.get<TListProjectTemplateV2LinkedProjectsResponse>(
      `/api/v2/project-templates/${templateId}/projects`,
      { params: { offset: projects.length, limit: LIST_PAGE_SIZE, search } }
    );
    totalCount = data.totalCount;
    projects.push(...data.projects);
    if (!data.projects.length) break;
  } while (projects.length < totalCount);

  return { projects, totalCount };
};

// Polls while a project is queued, or while one this page started applying hasn't been picked up yet (applyWatch), so
// statuses settle without a reload even when the background run takes a while to start.
export const useListProjectTemplateV2LinkedProjects = (
  { templateId, search }: { templateId: string; search?: string },
  { enabled, applyWatch = {} }: { enabled?: boolean; applyWatch?: TTemplateV2ApplyWatch } = {}
) => {
  return useQuery({
    queryKey: projectTemplateV2Keys.linkedProjects(templateId, search),
    queryFn: () => fetchAllLinkedProjects(templateId, search),
    enabled,
    refetchInterval: (query) =>
      isTemplateV2ApplyInFlight(query.state.data?.projects ?? [], applyWatch)
        ? PROJECT_TEMPLATE_V2_APPLY_POLL_MS
        : false
  });
};

// A read, though it is a POST: the preview plans every linked project without changing anything.
export const usePreviewProjectTemplateV2Apply = (
  { templateId, revision }: TPreviewProjectTemplateV2ApplyDTO,
  options?: { enabled?: boolean }
) => {
  return useQuery({
    queryKey: projectTemplateV2Keys.applyPreview({ templateId, revision }),
    queryFn: async () => {
      const { data } = await apiRequest.post<{ applyPreview: TProjectTemplateV2ApplyPreview }>(
        `/api/v2/project-templates/${templateId}/apply/preview`,
        { revision }
      );

      return data.applyPreview;
    },
    staleTime: 0,
    gcTime: 0,
    ...options
  });
};

export const useListProjectTemplateV2ManagedResources = (
  projectId: string,
  options?: { enabled?: boolean }
) => {
  return useQuery({
    queryKey: projectTemplateV2Keys.managedResources(projectId),
    queryFn: async () => {
      const { data } = await apiRequest.get<{
        managedResources: TProjectTemplateV2ManagedResource[];
      }>(`/api/v2/project-templates/projects/${projectId}/managed-resources`);

      return data.managedResources;
    },
    ...options
  });
};
