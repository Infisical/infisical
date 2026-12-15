import { lazy, Suspense } from "react";

import { isInfisicalCloud } from "@app/helpers/platform";

const ConsentManager = lazy(() => import("./ConsentManager"));

/**
 * The cookie consent banner and the tags that depend on it (GTM). Render it on the public login and signup pages
 * only, never inside the app. Infisical Cloud only, so self-hosted instances never load it or call infisical.com.
 */
export const CloudConsent = () =>
  isInfisicalCloud() ? (
    <Suspense fallback={null}>
      <ConsentManager />
    </Suspense>
  ) : null;
