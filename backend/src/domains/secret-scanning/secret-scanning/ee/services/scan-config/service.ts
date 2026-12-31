import type { TActorContext } from "@app/domains/lib/actor-context";

import type { TScanConfigRecord, TScanConfigView } from "../../models/scan-config";

export type TScanConfigService = {
  getConfig(input: { actor: TActorContext; projectId: string }): Promise<TScanConfigView>;
  // Refuses content the scanner can't parse.
  saveConfig(input: { actor: TActorContext; projectId: string; content: string | null }): Promise<TScanConfigRecord>;
};
