import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { PowerDnsConnectionSchema, ValidatePowerDnsConnectionCredentialsSchema } from "./powerdns-connection-schemas";

export type TPowerDnsConnection = z.infer<typeof PowerDnsConnectionSchema>;

export type TPowerDnsConnectionInput = z.infer<typeof ValidatePowerDnsConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.PowerDns;
  };

export type TValidatePowerDnsConnectionCredentialsSchema = typeof ValidatePowerDnsConnectionCredentialsSchema;

export type TPowerDnsConnectionConfig = DiscriminativePick<
  TPowerDnsConnectionInput,
  "method" | "app" | "credentials" | "gatewayId" | "gatewayPoolId"
> & {
  orgId: string;
};

export type TPowerDnsZone = {
  id: string;
  name: string;
};

export type TPowerDnsRecord = {
  content: string;
  disabled?: boolean;
};

export type TPowerDnsRrset = {
  name: string;
  type: string;
  ttl?: number;
  records?: TPowerDnsRecord[];
};
