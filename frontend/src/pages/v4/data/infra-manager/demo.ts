import { AppConnection } from "@app/hooks/api/appConnections/enums";
import type { TAvailableAppConnection } from "@app/hooks/api/appConnections/types";
import {
  demoInfraManagerActions,
  type TInfraManagerActions,
  useDemoInfraWorkspace
} from "@app/hooks/api/infraManager";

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

const actions = Object.fromEntries(
  Object.entries(demoInfraManagerActions).map(([name, action]) => [
    name,
    async (...args: unknown[]) => (action as (...input: unknown[]) => unknown)(...args)
  ])
) as TInfraManagerActions;

export const infraManagerDemo: InfraManagerAdapter = {
  useWorkspace: useDemoInfraWorkspace,
  actions,
  useAvailableConnections: (app) => ({
    data: (CONNECTIONS[app] ?? []).map(
      (connection) => ({ ...connection, app }) as TAvailableAppConnection
    ),
    isPending: false,
    error: null
  })
};
