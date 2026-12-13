import type { AppConnection } from "@app/hooks/api/appConnections/enums";
import type { TAvailableAppConnection } from "@app/hooks/api/appConnections/types";
import type { TInfraManagerActions, TInfraWorkspace } from "@app/hooks/api/infraManager";

import type { V4QueryResult } from "../contract";

export type InfraManagerAdapter = {
  /** Pass `detailRunId` to load that run's plan and logs into `runs`. */
  useWorkspace: (projectId: string, detailRunId?: string) => TInfraWorkspace;
  actions: TInfraManagerActions;
  /** Includes the connections the project owns along with the organization's. */
  useAvailableConnections: (
    app: AppConnection,
    projectId: string
  ) => V4QueryResult<TAvailableAppConnection[]>;
  /** The repositories the connection's GitHub App installation can see, as owner/name. */
  useRepositories: (connectionId: string) => V4QueryResult<string[]>;
  useBranches: (connectionId: string, repository: string) => V4QueryResult<string[]>;
};
