import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { SupabaseConnectionSchema, ValidateSupabaseConnectionCredentialsSchema } from "./supabase-connection-schemas";

export type TSupabaseConnection = z.infer<typeof SupabaseConnectionSchema>;

export type TSupabaseConnectionInput = z.infer<typeof ValidateSupabaseConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.Supabase;
  };

export type TValidateSupabaseConnectionCredentialsSchema = typeof ValidateSupabaseConnectionCredentialsSchema;

export type TSupabaseConnectionConfig = DiscriminativePick<TSupabaseConnection, "method" | "app" | "credentials"> & {
  orgId: string;
};

export type TSupabaseProject = {
  id: string;
  organization_id: string;
  name: string;
  region: string;
  created_at: Date;
  status: string;
  database: TSupabaseDatabase;
};

type TSupabaseDatabase = {
  host: string;
  version: string;
  postgres_engine: string;
  release_channel: string;
};

export type TSupabaseSecret = {
  name: string;
  value: string;
};
