import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { QoveryConnectionSchema, ValidateQoveryConnectionCredentialsSchema } from "./qovery-connection-schemas";

export type TQoveryConnection = z.infer<typeof QoveryConnectionSchema>;

export type TQoveryConnectionInput = z.infer<typeof ValidateQoveryConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.Qovery;
  };

export type TValidateQoveryConnectionCredentialsSchema = typeof ValidateQoveryConnectionCredentialsSchema;

export type TQoveryConnectionConfig = DiscriminativePick<TQoveryConnectionInput, "method" | "app" | "credentials">;

export type TQoveryPaginatedResponse<T> = {
  results?: T[];
  pagination?: {
    page: number;
    page_size: number;
    total_count: number;
    total_pages: number;
  };
};
