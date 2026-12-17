import { useState } from "react";

import { useV4Adapter } from "../../../../data/adapters";
import { buildResources } from "../../bridge/view-model";
import type { Secret } from "../../secrets-model";

const PAGE = 100;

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
  const [page, setPage] = useState<{ offset: number; after?: object }>({ offset: 0 });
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
      limit: PAGE,
      offset: page.offset
    },
    { enabled: !complete }
  );
  if (complete || overview.error) return entries;
  if (!overview.data || overview.data === page.after) return undefined;
  const found = buildResources({
    projectId: project,
    path,
    overview: overview.data,
    scopes: [],
    values: {}
  }).filter((resource): resource is Secret => resource.kind === "secret" && resource.name === name);
  if (!found.length && page.offset + PAGE < (overview.data.totalSecretCount ?? 0)) {
    setPage({ offset: page.offset + PAGE, after: overview.data });
    return undefined;
  }
  return [
    ...found,
    ...entries.filter((entry) => !found.some((copy) => copy.environment === entry.environment))
  ];
};
