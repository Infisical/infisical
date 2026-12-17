import { Suspense, useLayoutEffect } from "react";
import type { QueryClient } from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  type ErrorComponentProps,
  lazyRouteComponent,
  useRouterState
} from "@tanstack/react-router";

import { ThemeProvider } from "@app/context/ThemeContext";
import { adminQueryKeys, fetchServerConfig } from "@app/hooks/api/admin/queries";
import { TServerConfig } from "@app/hooks/api/admin/types";
import { authKeys } from "@app/hooks/api/auth/queries";
import { fetchAuthToken, shouldRetryAuthTokenFetch } from "@app/hooks/api/auth/refresh";
import { ProjectType } from "@app/hooks/api/projects/types";
import { useActiveProduct } from "@app/hooks/useActiveProduct";
import { V4Root, V4Scope } from "@app/pages/v4/V4Root";

type TRouterContext = {
  serverConfig: TServerConfig | null;
  queryClient: QueryClient;
  // Published by the Certificate Manager, Secret Scanning, PAM and Agent Vault layouts, whose URLs carry no $projectId.
  // Optional because only those branches of the tree set them; see useImplicitProjectId and
  // useImplicitProduct.
  implicitProjectId?: string;
  implicitProductType?: ProjectType;
  // Published by every product's layout and org-level pages; see useActiveProduct.
  productType?: ProjectType;
};

const RootPage = () => {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const activeProduct = useActiveProduct();

  useLayoutEffect(() => {
    const root = document.documentElement;
    if (activeProduct) root.dataset.product = activeProduct;
    else delete root.dataset.product;
  }, [activeProduct]);

  return (
    <ThemeProvider pathname={pathname}>
      <V4Root />
    </ThemeProvider>
  );
};

const V4ErrorPage = lazyRouteComponent(() => import("./v4/V4ErrorPage"), "V4ErrorPage");

// A failed root beforeLoad replaces RootPage, so the error page brings the theme and Cipher scope RootPage provides.
const RootErrorPage = (props: ErrorComponentProps) => {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  return (
    <ThemeProvider pathname={pathname}>
      <V4Scope>
        <Suspense fallback={null}>
          <V4ErrorPage {...props} />
        </Suspense>
      </V4Scope>
    </ThemeProvider>
  );
};

export const Route = createRootRouteWithContext<TRouterContext>()({
  component: RootPage,
  pendingMs: Infinity,
  pendingComponent: lazyRouteComponent(() => import("./v4/V4PageLoader"), "V4PageLoader"),
  errorComponent: RootErrorPage,
  notFoundComponent: lazyRouteComponent(() => import("./v4/V4NotFoundPage"), "V4NotFoundPage"),
  beforeLoad: async ({ context }) => {
    const authToken = await context.queryClient
      .fetchQuery({
        queryKey: authKeys.getAuthToken,
        queryFn: fetchAuthToken,
        staleTime: Infinity,
        retry: shouldRetryAuthTokenFetch
      })
      .catch(() => {
        // No valid refresh cookie — boot continues unauthenticated.
        // Downstream middlewares handle redirects for protected routes.
        return null;
      });

    const serverConfig = await context.queryClient.ensureQueryData({
      queryKey: adminQueryKeys.serverConfig(),
      queryFn: fetchServerConfig
    });
    return { authToken, serverConfig };
  }
});
