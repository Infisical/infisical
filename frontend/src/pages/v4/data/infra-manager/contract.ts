import type { AppConnection } from "@app/hooks/api/appConnections/enums";
import type { TAvailableAppConnection } from "@app/hooks/api/appConnections/types";
import type { TInfraManagerActions, TInfraWorkspace } from "@app/hooks/api/infraManager";

import type { V4QueryResult } from "../contract";

export type InfraManagerAdapter = {
  useWorkspace: (projectId: string) => TInfraWorkspace;
  actions: TInfraManagerActions;
  /** Organization connections: Infrastructure Management projects have no backend to own project connections yet. */
  useAvailableConnections: (app: AppConnection) => V4QueryResult<TAvailableAppConnection[]>;
};
