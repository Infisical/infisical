import { ProjectType } from "@app/db/schemas";

type TUsageRow = {
  name: string;
  id: string;
  projectId: string;
  projectName: string;
  projectSlug: string;
  projectType: string;
};

export type TConnectionUsageRows = {
  secretSyncs: TUsageRow[];
  secretRotations: TUsageRow[];
  dataSources: TUsageRow[];
  externalCas: TUsageRow[];
};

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

/** Groups the resources that reference a connection by the project they live in. */
export const groupConnectionUsageByProject = (data: TConnectionUsageRows): TConnectionProjectUsage[] => {
  const projectMap = new Map<string, TConnectionProjectUsage>();

  Object.entries(data).forEach(([resourceType, resources]) => {
    resources.forEach((resource) => {
      const { projectId, projectName, projectSlug, projectType, name, id, ...rest } = resource;

      const projectKey = projectId;

      if (!projectMap.has(projectKey)) {
        projectMap.set(projectKey, {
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
        });
      }

      const project = projectMap.get(projectKey)!;
      project.resources[resourceType as keyof TConnectionProjectUsage["resources"]].push({
        name,
        id,
        ...rest
      });
    });
  });

  return Array.from(projectMap.values());
};
