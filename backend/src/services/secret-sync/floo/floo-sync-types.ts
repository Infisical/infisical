import { z } from "zod";

import { TFlooConnection } from "@app/services/app-connection/floo";

import { CreateFlooSyncSchema, FlooSyncListItemSchema, FlooSyncSchema } from "./floo-sync-schemas";

export type TFlooSync = z.infer<typeof FlooSyncSchema>;

export type TFlooSyncInput = z.infer<typeof CreateFlooSyncSchema>;

export type TFlooSyncListItem = z.infer<typeof FlooSyncListItemSchema>;

export type TFlooSyncWithCredentials = TFlooSync & {
  connection: TFlooConnection;
};

export type TFlooListVariables = {
  apiKey: string;
  appId: string;
};

export type TPutFlooVariable = TFlooListVariables & {
  secretMap: { [key: string]: { value: string } };
};

export type TDeleteFlooVariable = TFlooListVariables & {
  keys: string[];
};
