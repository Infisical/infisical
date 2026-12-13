import { useListAvailableAppConnections } from "@app/hooks/api/appConnections/queries";
import { infraManagerActions, useInfraWorkspace } from "@app/hooks/api/infraManager";

import type { InfraManagerAdapter } from "./contract";

export const infraManagerLive: InfraManagerAdapter = {
  useWorkspace: useInfraWorkspace,
  actions: infraManagerActions,
  useAvailableConnections: (app, projectId) => useListAvailableAppConnections(app, projectId)
};
