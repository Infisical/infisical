import type { TActorContext } from "@app/domains/lib/actor-context";

import { AlertChannelType } from "../../models/enums";
import { TChannelRecipientInput } from "../alerts/service";

// A test runs against a channel the caller is still editing, so the config comes inline. `channelId` only names a
// saved channel to inherit secret fields from.
export type TTestAlertChannelInput = {
  actor: TActorContext;
  resourceType: string;
  resourceId?: string | null;
  projectId?: string | null;
  alertId?: string;
  channelId?: string;
  channelType: AlertChannelType;
  config?: Record<string, unknown>;
  recipients?: TChannelRecipientInput[];
  description?: string;
};

export type TTestAlertChannelResult = {
  // The actor already sent a test on this channel type within the cooldown; nothing was sent.
  rateLimited?: { retryAfterSeconds: number };
  success: boolean;
  deliveredTo?: number;
  error?: string;
  // For the audit log.
  projectId: string | null;
  resourceName: string | null;
};

export type TAlertChannelTestService = {
  // One test per actor, org and channel type per cooldown. The router answers rateLimited with a 429.
  testChannel(input: TTestAlertChannelInput): Promise<TTestAlertChannelResult>;
};
