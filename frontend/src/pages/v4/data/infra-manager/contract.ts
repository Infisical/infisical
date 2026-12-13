import type { AppConnection } from "@app/hooks/api/appConnections/enums";
import type { TAvailableAppConnection } from "@app/hooks/api/appConnections/types";
import type { TInfraManagerActions, TInfraWorkspace } from "@app/hooks/api/infraManager";

import type { V4QueryResult } from "../contract";

export type InfraManagerAdapter = {
  /** Pass `detailRunId` to load that run's plan and logs into `runs`. */
  useWorkspace: (projectId: string, detailRunId?: string) => TInfraWorkspace;
  actions: TInfraManagerActions;
  useAvailableConnections: (app: AppConnection) => V4QueryResult<TAvailableAppConnection[]>;
};
