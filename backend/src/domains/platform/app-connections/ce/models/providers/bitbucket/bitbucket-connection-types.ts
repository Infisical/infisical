import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  BitbucketConnectionSchema,
  ValidateBitbucketConnectionCredentialsSchema
} from "./bitbucket-connection-schemas";

export type TBitbucketConnection = z.infer<typeof BitbucketConnectionSchema>;

export type TBitbucketConnectionInput = z.infer<typeof ValidateBitbucketConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.Bitbucket;
  };

export type TValidateBitbucketConnectionCredentialsSchema = typeof ValidateBitbucketConnectionCredentialsSchema;

export type TBitbucketConnectionConfig = DiscriminativePick<
  TBitbucketConnectionInput,
  "method" | "app" | "credentials"
> & {
  orgId: string;
};

export type TGetBitbucketRepositoriesDTO = {
  connectionId: string;
  workspaceSlug: string;
};

export type TBitbucketWorkspace = {
  slug: string;
};

export type TBitbucketRepo = {
  uuid: string;
  full_name: string; // workspace-slug/repo-slug
  slug: string;
};

export type TGetBitbucketEnvironmentsDTO = {
  connectionId: string;
  workspaceSlug: string;
  repositorySlug: string;
};

export type TBitbucketEnvironment = {
  uuid: string;
  slug: string;
  name: string;
};

export type TBitbucketEnvironmentsResponse = {
  values: TBitbucketEnvironment[];
  next?: string;
};
