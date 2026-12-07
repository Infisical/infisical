import { createFileRoute } from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";

import { DynamicSecretOAuthCallbackQueryParamsSchema } from "./callbackSchema";
import { DynamicSecretOAuthCallbackPage } from "./DynamicSecretOAuthCallbackPage";

export const Route = createFileRoute("/_authenticate/dynamic-secrets/oauth/callback")({
  component: DynamicSecretOAuthCallbackPage,
  validateSearch: zodValidator(DynamicSecretOAuthCallbackQueryParamsSchema)
});
