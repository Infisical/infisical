import {
  infraAwsCredentialActions,
  infraManagerActions,
  useInfraAwsCredentials,
  useInfraAvailableConnections,
  useInfraBranches,
  useInfraRepositories,
  useInfraProject,
  useInfraStackName
} from "@app/hooks/api/infraManager";

import type { InfraManagerAdapter } from "./contract";

export const infraManagerLive: InfraManagerAdapter = {
  useInfraProject,
  useStackName: useInfraStackName,
  actions: infraManagerActions,
  useAvailableConnections: useInfraAvailableConnections,
  useAwsCredentials: useInfraAwsCredentials,
  awsCredentialActions: infraAwsCredentialActions,
  useRepositories: useInfraRepositories,
  useBranches: useInfraBranches
};
