import {
  infraManagerActions,
  useInfraAvailableConnections,
  useInfraBranches,
  useInfraRepositories,
  useInfraProject
} from "@app/hooks/api/infraManager";

import type { InfraManagerAdapter } from "./contract";

export const infraManagerLive: InfraManagerAdapter = {
  useInfraProject,
  actions: infraManagerActions,
  useAvailableConnections: useInfraAvailableConnections,
  useRepositories: useInfraRepositories,
  useBranches: useInfraBranches
};
