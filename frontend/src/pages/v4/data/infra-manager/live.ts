import {
  infraManagerActions,
  useInfraAvailableConnections,
  useInfraWorkspace
} from "@app/hooks/api/infraManager";

import type { InfraManagerAdapter } from "./contract";

export const infraManagerLive: InfraManagerAdapter = {
  useWorkspace: useInfraWorkspace,
  actions: infraManagerActions,
  useAvailableConnections: useInfraAvailableConnections
};
