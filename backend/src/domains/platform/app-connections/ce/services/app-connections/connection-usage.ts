import { ProjectType } from "@app/db/schemas";

import { TConnectionUsageRows } from "../dependencies";

type TResourceSummary = {
  name: string;
  id: string;
};

export type TConnectionProjectUsage = {
  id: string;
  name: string;
  slug: string;
  type: ProjectType;
  resources: {
    secretSyncs: TResourceSummary[];
    secretRotations: TResourceSummary[];
    dataSources: TResourceSummary[];
    externalCas: (TResourceSummary & { appConnectionId?: string; dnsAppConnectionId?: string })[];
  };
};

export const groupConnectionUsageByProject = (data: TConnectionUsageRows): TConnectionProjectUsage[] => {
  const projectMap = new Map<string, TConnectionProjectUsage>();

  Object.entries(data).forEach(([resourceType, resources]) => {
    resources.forEach((resource) => {
      const { projectId, projectName, projectSlug, projectType, name, id, ...rest } = resource;

      let project = projectMap.get(projectId);
      if (!project) {
        project = {
          id: projectId,
          name: projectName,
          slug: projectSlug,
          type: projectType as ProjectType,
          resources: {
            secretSyncs: [],
            secretRotations: [],
            dataSources: [],
            externalCas: []
          }
        };
        projectMap.set(projectId, project);
      }

      project.resources[resourceType as keyof TConnectionProjectUsage["resources"]].push({
        name,
        id,
        ...rest
      });
    });
  });

  return Array.from(projectMap.values());
};
