import { CipherScope } from "@infisical/cipher/scope";
import { Outlet, useMatch } from "@tanstack/react-router";

import { registerV4ErrorToastDetails } from "@app/components/notifications/errorToastDetailsModel";
import { PageTitleFallback } from "@app/components/PageTitle";
import "@app/pages/v4/cipher.css";

import { V4RouterProvider } from "./cipher-router";
import { v4ErrorToastDetails } from "./components/error-toast-details";
import { useV4AppTheme } from "./useV4Theme";

import "@infisical/cipher/fonts.css";

registerV4ErrorToastDetails(v4ErrorToastDetails);

export const V4Root = () => {
  // Public sharing pages can carry custom branding, so they never fall back to an Infisical title.
  const isPublic = Boolean(useMatch({ from: "/v4/_v4-public", shouldThrow: false }));
  return (
    <CipherScope className="flex h-dvh flex-col overflow-clip" theme={useV4AppTheme()}>
      {!isPublic && <PageTitleFallback />}
      <V4RouterProvider>
        <Outlet />
      </V4RouterProvider>
    </CipherScope>
  );
};
