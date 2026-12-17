import type { ReactNode } from "react";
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

export const V4Scope = ({ children }: { children: ReactNode }) => (
  <CipherScope className="flex h-dvh flex-col overflow-clip" theme={useV4AppTheme()}>
    <V4RouterProvider>{children}</V4RouterProvider>
  </CipherScope>
);

export const V4Root = () => {
  // Public sharing pages can carry custom branding, so they never fall back to an Infisical title.
  const isPublic = Boolean(useMatch({ from: "/_v4-public", shouldThrow: false }));
  return (
    <V4Scope>
      {!isPublic && <PageTitleFallback />}
      <Outlet />
    </V4Scope>
  );
};
