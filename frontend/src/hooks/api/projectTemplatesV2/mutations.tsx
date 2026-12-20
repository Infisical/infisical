import { useMutation, useQueryClient } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";

import { projectTemplateV2Keys } from "./queries";
import {
  TApplyProjectTemplateV2DTO,
  TCreateProjectTemplateV2DTO,
  TDeleteProjectTemplateV2DTO,
  TProjectTemplateV2ApplyRun,
  TProjectTemplateV2Response,
  TUpdateProjectTemplateV2DTO
} from "./types";

export const useCreateProjectTemplateV2 = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (payload: TCreateProjectTemplateV2DTO) => {
      const { data } = await apiRequest.post<TProjectTemplateV2Response>(
        "/api/v2/project-templates",
        payload
      );

      return data.projectTemplate;
    },
    onSuccess: (template) => {
      queryClient.setQueryData(projectTemplateV2Keys.byId(template.id), template);
      return queryClient.invalidateQueries({ queryKey: [...projectTemplateV2Keys.all, "list"] });
    }
  });
};

export const useUpdateProjectTemplateV2 = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ templateId, ...body }: TUpdateProjectTemplateV2DTO) => {
      const { data } = await apiRequest.put<TProjectTemplateV2Response>(
        `/api/v2/project-templates/${templateId}`,
        body
      );

      return data.projectTemplate;
    },
    onSuccess: (template) => {
      queryClient.setQueryData(projectTemplateV2Keys.byId(template.id), template);
      // Project links carry the template's name.
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: [...projectTemplateV2Keys.all, "list"] }),
        queryClient.invalidateQueries({ queryKey: [...projectTemplateV2Keys.all, "link"] })
      ]);
    }
  });
};

export const useDeleteProjectTemplateV2 = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ templateId }: TDeleteProjectTemplateV2DTO) => {
      const { data } = await apiRequest.delete<TProjectTemplateV2Response>(
        `/api/v2/project-templates/${templateId}`
      );

      return data.projectTemplate;
    },
    onSuccess: (_, { templateId }) => {
      queryClient.removeQueries({ queryKey: projectTemplateV2Keys.byId(templateId) });
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: [...projectTemplateV2Keys.all, "list"] }),
        queryClient.invalidateQueries({ queryKey: [...projectTemplateV2Keys.all, "link"] })
      ]);
    }
  });
};

export const useApplyProjectTemplateV2 = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ templateId, revision }: TApplyProjectTemplateV2DTO) => {
      const { data } = await apiRequest.post<{ applyRun: TProjectTemplateV2ApplyRun }>(
        `/api/v2/project-templates/${templateId}/apply/${revision}`
      );
      return data.applyRun;
    },
    onSuccess: (_, { templateId }) =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: projectTemplateV2Keys.byId(templateId) }),
        queryClient.invalidateQueries({ queryKey: projectTemplateV2Keys.projects(templateId) }),
        queryClient.invalidateQueries({ queryKey: [...projectTemplateV2Keys.all, "list"] }),
        queryClient.invalidateQueries({ queryKey: [...projectTemplateV2Keys.all, "link"] })
      ])
  });
};
