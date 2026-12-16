import { useV4Adapter } from "../../../../data/adapters";
import { buildResources } from "../../bridge/view-model";
import type { Secret } from "../../secrets-model";

export const useKeyEntries = ({
  entries,
  environments,
  complete
}: {
  entries: Secret[];
  environments: readonly string[];
  complete: boolean;
}): Secret[] | undefined => {
  const { project, path, name } = entries[0];
  const overview = useV4Adapter("secrets").useOverview(
    {
      projectId: project,
      secretPath: path,
      environments: [...environments],
      search: name,
      includeSecrets: true,
      includeFolders: false,
      includeImports: false,
      includeDynamicSecrets: false,
      includeSecretRotations: false,
      includeHoneyTokens: false,
      includeProxiedServices: false,
      limit: 100
    },
    { enabled: !complete }
  );
  if (complete) return entries;
  if (overview.error) return entries;
  if (!overview.data) return undefined;
  return buildResources({
    projectId: project,
    path,
    overview: overview.data,
    scopes: [],
    values: {}
  }).filter((resource): resource is Secret => resource.kind === "secret" && resource.name === name);
};
