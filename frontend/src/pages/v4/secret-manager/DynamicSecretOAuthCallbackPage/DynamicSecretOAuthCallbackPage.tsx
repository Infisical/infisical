import { useEffect, useRef, useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { Button } from "@infisical/cipher/ui/button";
import { Stack } from "@infisical/cipher/ui/layout";
import { StatusText } from "@infisical/cipher/ui/text";
import { QueryClientProvider } from "@tanstack/react-query";
import { useNavigate, useRouteContext, useRouterState, useSearch } from "@tanstack/react-router";

import { errorMessage, saved } from "../../access/toast";
import { AuthPage } from "../../auth/components/AuthPage";
import { useV4Adapter } from "../../data/adapters";
import { liveQueryClient } from "../../data/live-query-client";
import { orgHref, useGo, v4Path } from "../../links";

const PAGE_TITLE = "Connect Account";
const ROUTE = v4Path("/dynamic-secrets/oauth/callback");
const OVERVIEW = v4Path("/organizations/$orgId/projects/secret-management/$projectId/overview");

const Callback = () => {
  const search = useSearch({ from: ROUTE });
  const organizationId = useRouteContext({
    from: ROUTE,
    select: (context) => (context as { organizationId?: string }).organizationId
  });
  const navigate = useNavigate();
  const go = useGo();
  // The demo keeps its data set in `scenario`, so the way back must carry it like every demo link does.
  const scenario = useRouterState({
    select: (state) => (state.location.search as { scenario?: unknown }).scenario
  });
  const complete = useV4Adapter("secrets").useCompleteDynamicSecretOAuthCallback();
  const [failure, setFailure] = useState<string>();
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const { state, code, error, error_description: errorDescription } = search;
    if (!state) {
      setFailure(
        "This page is missing the sign-in details. Return to the dynamic secret and connect your account again."
      );
      return;
    }
    // An authorization code can be exchanged only once, so this runs once.
    complete
      .mutateAsync({ state, code, error, errorDescription })
      .then(({ dynamicSecretName, projectId, environment, secretPath }) => {
        saved(`Connected your account to ${dynamicSecretName}`);
        if (!organizationId) {
          go(v4Path("/"));
          return;
        }
        navigate({
          to: OVERVIEW,
          params: { orgId: organizationId, projectId },
          search: {
            secretPath,
            environments: [environment],
            ...(typeof scenario === "string" ? { scenario } : {})
          },
          replace: true
        });
      })
      .catch((err: unknown) =>
        setFailure(
          errorMessage(err) ??
            "Couldn't connect your account. Return to the dynamic secret and try again."
        )
      );
  }, [complete, search]);

  if (!failure)
    return (
      <AuthPage variant="focused" pageTitle={PAGE_TITLE} title="Connecting your account">
        <StatusText size="md" loading>
          Confirming the connection with Infisical
        </StatusText>
      </AuthPage>
    );

  return (
    <AuthPage
      variant="focused"
      pageTitle={PAGE_TITLE}
      title="Connection failed"
      description="Infisical didn't save the connection."
    >
      <Stack gap={16}>
        <Alert tone="bad" title={failure} />
        <Button
          variant="outline"
          size="lg"
          className="w-full"
          onClick={() => go(organizationId ? orgHref(organizationId, "/projects") : v4Path("/"))}
        >
          {organizationId ? "Back to Projects" : "Back to Infisical"}
        </Button>
      </Stack>
    </AuthPage>
  );
};

export const DynamicSecretOAuthCallbackPage = () => (
  <QueryClientProvider client={liveQueryClient}>
    <Callback />
  </QueryClientProvider>
);
