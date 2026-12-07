import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useRouteContext, useSearch } from "@tanstack/react-router";
import axios from "axios";
import { CircleAlertIcon } from "lucide-react";

import { AuthPageLayout } from "@app/components/auth/AuthPageLayout";
import { AuthPagePanel } from "@app/components/auth/AuthPagePanel";
import { createNotification } from "@app/components/notifications";
import { PageTitle } from "@app/components/PageTitle";
import {
  Alert,
  AlertDescription,
  Button,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle
} from "@app/components/v3";
import { useCompleteDynamicSecretOAuthCallback } from "@app/hooks/api";

const failureMessage = (error: unknown) => {
  if (axios.isAxiosError<{ message?: unknown }>(error)) {
    const message = error.response?.data?.message;
    if (typeof message === "string") return message;
  }
  return "Couldn't connect your account. Return to the dynamic secret and try again.";
};

export const DynamicSecretOAuthCallbackPage = () => {
  const search = useSearch({ from: "/_authenticate/dynamic-secrets/oauth/callback" });
  const organizationId = useRouteContext({
    from: "/_authenticate",
    select: (context) => context.organizationId
  });
  const navigate = useNavigate();
  const completeCallback = useCompleteDynamicSecretOAuthCallback();
  const [failure, setFailure] = useState<string | null>(null);
  const hasStarted = useRef(false);

  useEffect(() => {
    if (hasStarted.current) return;
    hasStarted.current = true;

    const { state, code, error, error_description: errorDescription } = search;
    if (!state) {
      setFailure(
        "This page is missing the sign-in details. Return to the dynamic secret and connect your account again."
      );
      return;
    }

    completeCallback
      .mutateAsync({ state, code, error, errorDescription })
      .then(({ dynamicSecretName, projectId, environment, secretPath }) => {
        createNotification({
          type: "success",
          text: `Connected your account to ${dynamicSecretName}`
        });
        if (!organizationId) {
          navigate({ to: "/", replace: true });
          return;
        }
        navigate({
          to: "/organizations/$orgId/projects/secret-management/$projectId/overview",
          params: { orgId: organizationId, projectId },
          search: { secretPath, environments: [environment] },
          replace: true
        });
      })
      .catch((err: unknown) => setFailure(failureMessage(err)));
    // Runs once: an authorization code can be exchanged only once.
  }, []);

  return (
    <AuthPageLayout variant="focused" showFooter={false}>
      <PageTitle title="Connect Account" />
      <AuthPagePanel>
        <CardHeader>
          <CardTitle>{failure ? "Connection Failed" : "Connecting Your Account"}</CardTitle>
          <CardDescription>
            {failure
              ? "Infisical didn't save the connection."
              : "Confirming the connection with Infisical."}
          </CardDescription>
        </CardHeader>
        {failure && (
          <CardContent className="mt-4 flex flex-col gap-4">
            <Alert variant="danger">
              <CircleAlertIcon />
              <AlertDescription>{failure}</AlertDescription>
            </Alert>
            <div>
              <Button asChild variant="outline">
                {organizationId ? (
                  <Link to="/organizations/$orgId/projects" params={{ orgId: organizationId }}>
                    Back to Projects
                  </Link>
                ) : (
                  <Link to="/">Back to Infisical</Link>
                )}
              </Button>
            </div>
          </CardContent>
        )}
      </AuthPagePanel>
    </AuthPageLayout>
  );
};
