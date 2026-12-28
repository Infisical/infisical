import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  DNSMadeEasyConnectionSchema,
  ValidateDNSMadeEasyConnectionCredentialsSchema
} from "./dns-made-easy-connection-schema";

export type TDNSMadeEasyConnection = z.infer<typeof DNSMadeEasyConnectionSchema>;

export type TDNSMadeEasyConnectionInput = z.infer<typeof ValidateDNSMadeEasyConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.DNSMadeEasy;
  };

export type TValidateDNSMadeEasyConnectionCredentialsSchema = typeof ValidateDNSMadeEasyConnectionCredentialsSchema;

export type TDNSMadeEasyConnectionConfig = DiscriminativePick<
  TDNSMadeEasyConnectionInput,
  "method" | "app" | "credentials"
> & {
  orgId: string;
};

export type TDNSMadeEasyZone = {
  id: string;
  name: string;
};
