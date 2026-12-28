import { useState } from "react";

import { useV4Adapter } from "../../../../data/adapters";
import { buildResources } from "../../bridge/view-model";
import type { Secret } from "../../secrets-model";

const PAGE = 100;

export type KeyEntries = {
  entries?: Secret[];
  failed: boolean;
  retrying: boolean;
  retry: () => void;
};

export const useKeyEntries = ({
  entries,
  environments,
  complete
}: {
  entries: Secret[];
  environments: readonly string[];
  complete: boolean;
}): KeyEntries => {
  const { project = "", path = "", name = "" } = entries[0] ?? {};
  const lookup = JSON.stringify([project, path, name, environments]);
  const [paging, setPaging] = useState<{ lookup: string; offset: number; after?: object }>();
  const page = paging?.lookup === lookup ? paging : { offset: 0, after: undefined };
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
    { enabled: !complete && entries.length > 0 }
  );
  const retry = () => {
    overview.refetch();
  };
  const done = (resolved?: Secret[]): KeyEntries => ({
    entries: resolved,
    failed: false,
    retrying: false,
    retry
  });
  if (complete || !entries.length) return done(entries);
  if (overview.error)
    return {
      failed: true,
      retrying: Boolean(overview.isFetching),
      retry
    };
  if (!overview.data || overview.isPlaceholderData || overview.data === page.after) return done();
  const found = buildResources({
    projectId: project,
    path,
    overview: overview.data,
    scopes: [],
    values: {}
  }).filter((resource): resource is Secret => resource.kind === "secret" && resource.name === name);
  if (!found.length && page.offset + PAGE < (overview.data.totalSecretCount ?? 0)) {
    setPaging({ lookup, offset: page.offset + PAGE, after: overview.data });
    return done();
  }
  return done([
    ...found,
    ...entries.filter((entry) => !found.some((copy) => copy.environment === entry.environment))
  ]);
};
