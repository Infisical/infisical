import { ErrorState } from "@infisical/cipher/patterns/error-state";
import { Button } from "@infisical/cipher/ui/button";
import { type ErrorComponentProps, useNavigate } from "@tanstack/react-router";

import { PageTitle } from "@app/components/PageTitle";
import { getBlockedMessage, isOrganizationBlockedError } from "@app/helpers/blocklist";
import { useLogoutUser } from "@app/hooks/api";

import { useErrorContext } from "./errorDetails";
import { v4Path } from "./links";
import { RequestAccessAction } from "./RequestAccessAction";

const ORG_BLOCKED_MESSAGE =
  "Access to this organization has been restricted. Contact support@infisical.com if you believe this is a mistake.";

const OrgBlockedActions = () => {
  const navigate = useNavigate();
  const logout = useLogoutUser();
  return (
    <>
      <Button variant="accent" asChild>
        <a href={`${v4Path("/login/select-organization")}?force=true`}>Switch organization</a>
      </Button>
      <Button
        variant="outline"
        loading={logout.isPending}
        onClick={async () => {
          try {
            await logout.mutateAsync();
          } finally {
            navigate({ to: v4Path("/login") });
          }
        }}
      >
        Log out
      </Button>
    </>
  );
};

export const V4ErrorPage = ({
  error,
  projectId: deniedProjectId,
  accessTarget
}: ErrorComponentProps & { projectId?: string; accessTarget?: string }) => {
  const { status, projectAccessDenied, details, homeHref, ...context } = useErrorContext(error);
  const projectId = deniedProjectId ?? context.projectId;
  if (isOrganizationBlockedError(error))
    return (
      <>
        <PageTitle title="Organization blocked" />
        <ErrorState
          preset="forbidden"
          description={getBlockedMessage(error) ?? ORG_BLOCKED_MESSAGE}
          details={details}
          actions={<OrgBlockedActions />}
        />
      </>
    );
  if (status === 403)
    return (
      <>
        <PageTitle title="Access denied" />
        <ErrorState
          preset="forbidden"
          description={
            projectAccessDenied
              ? `You aren't a member of ${accessTarget ?? "this project"}.`
              : undefined
          }
          details={details}
          homeHref={homeHref}
          actions={
            projectAccessDenied && projectId ? (
              <RequestAccessAction projectId={projectId} name={accessTarget} />
            ) : undefined
          }
        />
      </>
    );
  return (
    <>
      <PageTitle title="Something went wrong" />
      <ErrorState preset="crash" error={error} details={details} homeHref={homeHref} />
    </>
  );
};
