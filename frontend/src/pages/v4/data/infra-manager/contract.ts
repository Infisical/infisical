import type { AppConnection } from "@app/hooks/api/appConnections/enums";
import type { TAvailableAppConnection } from "@app/hooks/api/appConnections/types";
import type {
  TInfraAwsCredentialActions,
  TInfraAwsCredentials,
  TInfraManagerActions,
  TInfraProject,
  TInfraScope
} from "@app/hooks/api/infraManager";

import type { V4QueryResult } from "../contract";

export type InfraManagerAdapter = {
  /**
   * A null `stackId` reads the project itself: its stacks, variables and shared settings.
   * Pass `detailRunId` to load that run's plan and logs into `runs`.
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
  /** The scope's own AWS credentials, null when it has none. A stack's never include the project's. */
  useAwsCredentials: (scope: TInfraScope) => V4QueryResult<TInfraAwsCredentials | null>;
  awsCredentialActions: TInfraAwsCredentialActions;
  useRepositories: (connectionId: string) => V4QueryResult<string[]>;
  useBranches: (connectionId: string, repository: string) => V4QueryResult<string[]>;
};
