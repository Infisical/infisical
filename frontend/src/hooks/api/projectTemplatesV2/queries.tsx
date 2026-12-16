import { useQuery, UseQueryOptions } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";

import {
  TListProjectTemplatesV2DTO,
  TListProjectTemplatesV2Response,
  TProjectTemplateV2,
  TProjectTemplateV2Response
} from "./types";

export const projectTemplateV2Keys = {
  all: ["project-template-v2"] as const,
  list: (params: TListProjectTemplatesV2DTO = {}) =>
    [...projectTemplateV2Keys.all, "list", params] as const,
  byId: (templateId: string) => [...projectTemplateV2Keys.all, "by-id", templateId] as const
};

export const fetchProjectTemplatesV2 = async (params: TListProjectTemplatesV2DTO) => {
  const { data } = await apiRequest.get<TListProjectTemplatesV2Response>(
    "/api/v2/project-templates",
    { params }
  );

  return data;
};

export const useListProjectTemplatesV2 = (
  params: TListProjectTemplatesV2DTO = {},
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
    queryFn: () => fetchProjectTemplatesV2(params),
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
