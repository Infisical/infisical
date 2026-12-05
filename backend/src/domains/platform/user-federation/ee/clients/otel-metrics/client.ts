import { recordSsoConfigChangeMetric, SsoConfigAction } from "@app/lib/telemetry/metrics";
import { SsoProvider } from "@app/lib/types";

import { SsoConfigChange, TSsoConfigMetrics } from "../../services/dependencies";

const ACTIONS: Record<SsoConfigChange, SsoConfigAction> = {
  [SsoConfigChange.Create]: SsoConfigAction.Create,
  [SsoConfigChange.Update]: SsoConfigAction.Update,
  [SsoConfigChange.Delete]: SsoConfigAction.Delete
};

export class OtelSsoConfigMetrics implements TSsoConfigMetrics {
  // eslint-disable-next-line class-methods-use-this
  recordConfigChange({ provider, action, orgId }: { provider: SsoProvider; action: SsoConfigChange; orgId: string }) {
    recordSsoConfigChangeMetric({ provider, action: ACTIONS[action], orgId });
  }
}
