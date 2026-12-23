import { AppConnection } from "@app/hooks/api/appConnections/enums";
import type { TAvailableAppConnection } from "@app/hooks/api/appConnections/types";
import {
  demoInfraAwsCredentialActions,
  demoInfraManagerActions,
  useDemoInfraAwsCredentials,
  type TInfraManagerActions,
  useDemoInfraProject,
  useDemoInfraStackName
} from "@app/hooks/api/infraManager";

import type { InfraManagerAdapter } from "./contract";

const CONNECTIONS: Partial<Record<AppConnection, { id: string; name: string }[]>> = {
  [AppConnection.AWS]: [
    { id: "demo-aws-prod", name: "aws-production" },
    { id: "demo-aws-staging", name: "aws-staging" }
  ],
  [AppConnection.GitHubIac]: [{ id: "demo-github", name: "acme-github" }],
  [AppConnection.GitLab]: [{ id: "demo-gitlab", name: "acme-gitlab" }],
  [AppConnection.GCP]: [{ id: "demo-gcp", name: "gcp-platform" }]
};

const REPOSITORIES = ["acme/infrastructure", "acme/platform-modules", "acme/network"];
const BRANCHES = ["main", "staging", "release"];

const actions = Object.fromEntries(
  Object.entries(demoInfraManagerActions).map(([name, action]) => [
    name,
    async (...args: unknown[]) => (action as (...input: unknown[]) => unknown)(...args)
  ])
) as TInfraManagerActions;

export const infraManagerDemo: InfraManagerAdapter = {
  useInfraProject: useDemoInfraProject,
  useStackName: useDemoInfraStackName,
  actions,
  useAvailableConnections: (app) => ({
    data: (CONNECTIONS[app] ?? []).map(
      (connection) => ({ ...connection, app }) as TAvailableAppConnection
    ),
    isPending: false,
    error: null
  }),
  useAwsCredentials: useDemoInfraAwsCredentials,
  awsCredentialActions: demoInfraAwsCredentialActions,
  useRepositories: (connectionId) => ({
    data: connectionId ? REPOSITORIES : undefined,
    isPending: false,
    error: null
  }),
  useBranches: (connectionId, repository) => ({
    data: connectionId && repository ? BRANCHES : undefined,
    isPending: false,
    error: null
  })
};
