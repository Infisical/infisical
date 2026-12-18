import type { AppConnection } from "@app/hooks/api/appConnections/enums";
import type { TAvailableAppConnection } from "@app/hooks/api/appConnections/types";
import type { TInfraManagerActions, TInfraProject } from "@app/hooks/api/infraManager";

import type { V4QueryResult } from "../contract";

export type InfraManagerAdapter = {
  /**
   * A null `stackId` reads the project itself: its stacks, variables and shared settings.
   * Pass `detailRunId` to load that run's plan and logs into `runs`.
   * `settings.lock.runId` names the run holding the stack's lock, which is what a queued run waits for.
   */
  useInfraProject: (
    projectId: string,
    stackId: string | null,
    detailRunId?: string
  ) => TInfraProject;
  /** The name of a stack, for the navigation around its pages. Reads nothing when `stackId` is null. */
  useStackName: (projectId: string, stackId: string | null) => string | undefined;
  actions: TInfraManagerActions;
  /** Includes the connections the project owns along with the organization's. */
  useAvailableConnections: (
    app: AppConnection,
    projectId: string
  ) => V4QueryResult<TAvailableAppConnection[]>;
  useRepositories: (connectionId: string) => V4QueryResult<string[]>;
  useBranches: (connectionId: string, repository: string) => V4QueryResult<string[]>;
};
