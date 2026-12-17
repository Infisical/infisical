import { lazy, Suspense } from "react";
import { Toaster } from "@infisical/cipher/ui/sonner";
import { useSearch } from "@tanstack/react-router";

import { isPublicOauthClientId } from "@app/helpers/oauthClients";

import { V4PageLoader } from "../../V4PageLoader";
import { OauthConsentPage } from "./OauthConsentPage";

// Consent for public clients (an MCP client identified by its metadata URL) is not ported yet, so it
// still renders the Classic page.
const PublicClientConsentPage = lazy(() =>
  import("@app/pages/organization/OauthConsentPage/OauthConsentPage").then((module) => ({
    default: module.OauthConsentPage
  }))
);

export const OauthConsentRoutePage = () => {
  const { client_id: clientId } = useSearch({ from: "/organization/oauth-consent" });
  if (!isPublicOauthClientId(clientId)) return <OauthConsentPage />;
  return (
    <Suspense fallback={<V4PageLoader />}>
      <PublicClientConsentPage />
      <Toaster />
    </Suspense>
  );
};
