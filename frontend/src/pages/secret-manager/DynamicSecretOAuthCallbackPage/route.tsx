import { createFileRoute } from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";

import { DynamicSecretOAuthCallbackQueryParamsSchema } from "@app/components/dynamic-secrets/oauthConnection";
import { handoffToV4 } from "@app/helpers/v4Bridge";

import { DynamicSecretOAuthCallbackPage } from "./DynamicSecretOAuthCallbackPage";

export const Route = createFileRoute("/_authenticate/dynamic-secrets/oauth/callback")({
  component: DynamicSecretOAuthCallbackPage,
  validateSearch: zodValidator(DynamicSecretOAuthCallbackQueryParamsSchema),
  beforeLoad: ({ location }) => handoffToV4(location)
});
