import { AppConnection } from "@app/hooks/api/appConnections/enums";
import type { TAvailableAppConnection } from "@app/hooks/api/appConnections/types";
import { infraManagerActions, useInfraWorkspace } from "@app/hooks/api/infraManager";

import type { InfraManagerAdapter } from "./contract";

const CONNECTIONS: Partial<Record<AppConnection, { id: string; name: string }[]>> = {
  [AppConnection.AWS]: [
    { id: "demo-aws-prod", name: "aws-production" },
    { id: "demo-aws-staging", name: "aws-staging" }
  ],
  [AppConnection.GitHub]: [{ id: "demo-github", name: "acme-github" }],
  [AppConnection.GitLab]: [{ id: "demo-gitlab", name: "acme-gitlab" }],
  [AppConnection.GCP]: [{ id: "demo-gcp", name: "gcp-platform" }]
};

// There is no backend yet, so live mode already runs on the browser-local workspace store. Demo shares it; give
// this its own fixture store once live reads from the API.
export const infraManagerDemo: InfraManagerAdapter = {
  useWorkspace: useInfraWorkspace,
  actions: infraManagerActions,
  useAvailableConnections: (app) => ({
    data: (CONNECTIONS[app] ?? []).map(
      (connection) => ({ ...connection, app }) as TAvailableAppConnection
    ),
    isPending: false,
    error: null
  })
};
