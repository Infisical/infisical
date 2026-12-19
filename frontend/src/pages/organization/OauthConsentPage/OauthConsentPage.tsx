import { ReactNode, useState } from "react";
import { useNavigate, useRouteContext, useSearch } from "@tanstack/react-router";
import { addSeconds, formatISO } from "date-fns";
import {
  ArrowLeftRightIcon,
  CheckCircle2,
  CheckIcon,
  InfoIcon,
  Loader2,
  TriangleAlertIcon,
  XIcon
} from "lucide-react";

import { createNotification } from "@app/components/notifications";
import { PageTitle } from "@app/components/PageTitle";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  AnimatedCollapse,
  Badge,
  Button,
  Card,
  CardDescription,
  CardTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  OrgIcon,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton
} from "@app/components/v3";
import { cn } from "@app/components/v3/utils";
import { SessionStorageKeys } from "@app/const";
import { useUser } from "@app/context";
import {
  getProductCapabilities,
  getProductGrantedScopes,
  getRequestedProductAccess,
  NO_ACCESS_LEVEL,
  TRequestedProductAccess
} from "@app/helpers/oauthAccessLevels";
import { getSsoEnforcementError } from "@app/helpers/ssoEnforcement";
import { useGetOauthAuthorizeInfo, useOauthConsent } from "@app/hooks/api";
import {
  TOrgWithSubOrgs,
  useGetOrganizationById,
  useGetOrganizationsWithSubOrgs
} from "@app/hooks/api/organization/queries";

// Long enough to pick an organization and pass its MFA or SSO before returning here.
const ORG_SWITCH_RETURN_TTL_SECONDS = 300;

const ConsentDetailRow = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="flex min-h-10 items-center justify-between gap-4 px-3.5 py-2">
    <dt className="shrink-0 text-xs text-accent">{label}</dt>
    <dd className="flex min-w-0 items-center justify-end gap-2 text-sm text-foreground">
      {children}
    </dd>
  </div>
);

export const OauthConsentPage = () => {
  const [isRedirecting, setIsRedirecting] = useState(false);
  const [accessLevels, setAccessLevels] = useState<Record<string, string>>({});
  const [activeProductKey, setActiveProductKey] = useState<string>();

  const navigate = useNavigate();
  const { user } = useUser();

  const search = useSearch({
    from: "/_authenticate/organization/oauth-consent"
  });

  const organizationId = useRouteContext({
    from: "/_authenticate",
    select: (el) => el.organizationId
  });

  const {
    data: authorizeInfo,
    isPending: isInfoPending,
    error: authorizeInfoError
  } = useGetOauthAuthorizeInfo(
    search.client_id,
    search.redirect_uri,
    search.scope,
    search.resource
  );

  // A public client is granted the organization the user is signed in to, so name it. A registered client is granted
  // the organization it belongs to, which this page does not know.
  const isPublicClient = Boolean(authorizeInfo?.publicClientHost);
  const { data: organization, isPending: isOrganizationPending } = useGetOrganizationById(
    organizationId ?? "",
    { enabled: isPublicClient && Boolean(organizationId) }
  );
  // The backend refuses consent for a public client from a sub-organization session, so the switcher offers only
  // parent organizations, and a request opened from a sub-organization must switch before it can be authorized.
  const isSubOrganizationSession =
    isPublicClient &&
    Boolean(organization?.rootOrgId) &&
    organization?.id !== organization?.rootOrgId;
  // A public client can only be granted the MCP server, which the backend refuses while the organization has it off.
  const isMcpTurnedOff = isPublicClient && organization?.mcpEnabled === false;
  const { data: userOrganizations } = useGetOrganizationsWithSubOrgs();
  const switchableOrganizations = (userOrganizations ?? []).filter(
    ({ id }) => id !== organizationId
  );
  const canSwitchOrganization = isPublicClient && switchableOrganizations.length > 0;
  const requestedScopes = (authorizeInfo?.requestedScopes ?? []).map(({ scope }) => scope);
  const requestedProducts = getRequestedProductAccess(requestedScopes);
  const getAccessLevel = ({ key }: TRequestedProductAccess) =>
    accessLevels[key] ?? NO_ACCESS_LEVEL.level;
  const getGrantedScopes = (productAccess: TRequestedProductAccess) =>
    getProductGrantedScopes(productAccess, getAccessLevel(productAccess), requestedScopes);
  const grantedScopes = requestedProducts.flatMap(getGrantedScopes);
  const isNothingGranted = requestedScopes.length > 0 && grantedScopes.length === 0;

  const isGrantingSecretValues = grantedScopes.includes("secrets:read");
  const isDescribeOnlyOffered = requestedProducts.some(({ levels }) =>
    levels.some(({ level }) => level === "describe")
  );
  const isGrantingPrivateKeys = grantedScopes.includes("certificate-manager:write");
  const sensitiveGrants = [
    ...(isGrantingSecretValues
      ? [
          {
            data: "secret values",
            choice: isDescribeOnlyOffered ? "Describe Only for Secrets Management" : undefined
          }
        ]
      : []),
    ...(isGrantingPrivateKeys
      ? [{ data: "certificate private keys", choice: "Read Only for Certificate Manager" }]
      : [])
  ];
  const saferChoices = sensitiveGrants.flatMap(({ choice }) => (choice ? [choice] : []));
  const keptData =
    saferChoices.length === sensitiveGrants.length
      ? "them"
      : sensitiveGrants.flatMap(({ data, choice }) => (choice ? [data] : [])).join(" and ");

  const { mutateAsync: consentOauth, isPending: isConsenting } = useOauthConsent();

  // The backend validates client + redirect URI when fetching authorize info. Until that
  // succeeds we must not trust the redirect_uri from the URL (otherwise Deny is an open redirect).
  const isRequestValidated = !isInfoPending && Boolean(authorizeInfo) && !authorizeInfoError;

  // This client requires PKCE but the request did not include a code_challenge. Surface it
  // before the user consents instead of failing the authorize call afterwards.
  const isPkceMissing = Boolean(authorizeInfo?.requirePkce) && !search.code_challenge;

  const clientName = authorizeInfo?.clientName ?? "Application";

  const handleAuthorize = async () => {
    const { callbackUrl } = await consentOauth({
      clientId: search.client_id,
      redirectUri: search.redirect_uri,
      state: search.state,
      codeChallenge: search.code_challenge,
      codeChallengeMethod: search.code_challenge_method,
      scope: grantedScopes.join(" "),
      resource: search.resource
    });

    setIsRedirecting(true);
    window.location.href = callbackUrl;
  };

  const handleDeny = () => {
    // Only redirect once the backend has confirmed the redirect_uri is registered for this client
    if (!isRequestValidated) return;

    const denyUrl = new URL(search.redirect_uri);
    denyUrl.searchParams.set("error", "access_denied");
    if (search.state) denyUrl.searchParams.set("state", search.state);
    window.location.href = denyUrl.toString();
  };

  // The organization picker selects `org_id` as it loads, which issues a session token for that organization (after
  // MFA when required) and then returns to the stored URL. Naming the organization keeps the picker's list, which
  // includes sub-organizations, out of the way. SSO enforcement is checked first because it would open that list.
  const handleSwitchOrganization = (targetOrganization: TOrgWithSubOrgs) => {
    const ssoEnforcementError = getSsoEnforcementError(targetOrganization);
    if (ssoEnforcementError) {
      createNotification({ text: ssoEnforcementError, type: "error" });
      return;
    }

    sessionStorage.setItem(
      SessionStorageKeys.ORG_LOGIN_SUCCESS_REDIRECT_URL,
      JSON.stringify({
        expiry: formatISO(addSeconds(new Date(), ORG_SWITCH_RETURN_TTL_SECONDS)),
        data: window.location.href
      })
    );
    navigate({ to: "/login/select-organization", search: { org_id: targetOrganization.id } });
  };

  if (isRedirecting) {
    return (
      <>
        <PageTitle title="Authorize Application" />
        <div className="flex min-h-dvh flex-col items-center justify-center bg-page">
          <Card className="w-full max-w-md items-center text-center">
            <div className="flex size-16 items-center justify-center rounded-full bg-success/10">
              <CheckCircle2 className="size-8 text-success" />
            </div>
            <CardTitle className="justify-center">Authorization Successful</CardTitle>
            <CardDescription className="flex items-center justify-center gap-2">
              <Loader2 className="size-3.5 animate-spin" />
              Redirecting back to the application
            </CardDescription>
          </Card>
        </div>
      </>
    );
  }

  const renderHeader = () => (
    <div className="flex flex-col items-center gap-3 text-center">
      <div className="flex items-center gap-3">
        <div className="flex size-13 items-center justify-center rounded-lg border border-border bg-container text-xl text-foreground">
          {isInfoPending ? (
            <Skeleton className="size-5" />
          ) : (
            clientName.trim().charAt(0).toUpperCase()
          )}
        </div>
        <div aria-hidden className="flex items-center gap-1 text-muted">
          <span className="w-3.5 border-t border-dashed border-current" />
          <ArrowLeftRightIcon className="size-3.5" />
          <span className="w-3.5 border-t border-dashed border-current" />
        </div>
        <div className="flex size-13 items-center justify-center rounded-lg border border-border bg-container">
          <img src="/images/gradientLogo.svg" className="w-7" alt="Infisical" />
        </div>
      </div>
      {isInfoPending ? (
        <div className="flex w-full flex-col items-center gap-2">
          <Skeleton className="h-6 w-1/3" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      ) : (
        <div className="flex flex-col items-center gap-1">
          <h1 className="font-alliance text-xl font-normal text-foreground">
            {authorizeInfo ? clientName : "Authorize Application"}
          </h1>
          <p className="max-w-84 text-sm text-label">
            {authorizeInfo
              ? "wants to access your Infisical organization and act on your behalf."
              : "An external application is requesting access to your Infisical account."}
          </p>
        </div>
      )}
    </div>
  );

  const renderDetails = () => {
    if (isInfoPending) return <Skeleton className="h-40 w-full" />;
    if (!authorizeInfo) return null;

    return (
      <div className="flex flex-col gap-2">
        <dl className="divide-y divide-border rounded-lg border border-border bg-container">
          {isPublicClient && (
            <ConsentDetailRow label="Organization">
              <OrgIcon aria-hidden className="size-3.5 shrink-0 text-org" />
              {isOrganizationPending ? (
                <Skeleton className="h-4 w-20" />
              ) : (
                <span className="min-w-0 truncate">{organization?.name}</span>
              )}
              {canSwitchOrganization && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="link" size="xs" className="text-org" isDisabled={isConsenting}>
                      Switch
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="max-w-72 min-w-48">
                    {switchableOrganizations.map((switchableOrganization) => (
                      <DropdownMenuItem
                        key={switchableOrganization.id}
                        onClick={() => handleSwitchOrganization(switchableOrganization)}
                      >
                        <OrgIcon className="text-org" />
                        <span className="min-w-0 truncate">{switchableOrganization.name}</span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </ConsentDetailRow>
          )}
          <ConsentDetailRow label="Account">
            <span className="min-w-0 truncate">{user.email || user.username}</span>
          </ConsentDetailRow>
          <ConsentDetailRow label="Application">
            <span className="min-w-0 truncate">{clientName}</span>
            {/* The name comes from the application's own metadata document, so any site can claim any name. */}
            {isPublicClient && <Badge variant="warning">Self-reported</Badge>}
          </ConsentDetailRow>
          {isRequestValidated && (
            <ConsentDetailRow label="Redirects to">
              <code
                title={search.redirect_uri}
                className="min-w-0 truncate font-mono text-xs text-foreground"
              >
                {search.redirect_uri}
              </code>
            </ConsentDetailRow>
          )}
        </dl>
        {isPublicClient && (
          <p className="flex gap-2 text-xs text-accent">
            <InfoIcon aria-hidden className="mt-px size-3.5 shrink-0" />
            <span>
              Infisical can&apos;t verify this app&apos;s name, which{" "}
              {authorizeInfo.publicClientHost} provides. Continue only if you started this sign-in
              from {clientName}.
            </span>
          </p>
        )}
        {!isPublicClient && authorizeInfo.clientDescription && (
          <p className="text-xs text-accent">{authorizeInfo.clientDescription}</p>
        )}
      </div>
    );
  };

  const renderAccess = () => {
    if (isInfoPending) return <Skeleton className="h-72 w-full" />;
    if (!authorizeInfo) return null;

    if (requestedProducts.length === 0) {
      return (
        <div className="flex flex-col gap-2">
          <div className="flex items-baseline justify-between gap-4">
            <p className="text-sm font-medium text-foreground">Account access</p>
            <p className="text-xs text-accent">Within your existing permissions</p>
          </div>
          <p className="text-sm text-label">
            {clientName} will be able to act on your behalf with your existing Infisical permissions
            until you revoke its session.
          </p>
        </div>
      );
    }

    const activeProduct =
      requestedProducts.find(({ key }) => key === activeProductKey) ?? requestedProducts[0];
    const capabilities = getProductCapabilities(activeProduct, getGrantedScopes(activeProduct));
    const grantedCount = capabilities.filter(({ isGranted }) => isGranted).length;

    return (
      <div className="grid gap-4 md:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
        <div className="flex flex-col gap-3">
          <div className="flex items-baseline justify-between gap-4">
            <p className="text-sm font-medium text-foreground">Access</p>
            <p className="text-xs text-accent">Within your existing permissions</p>
          </div>
          {requestedProducts.map((productAccess) => {
            const selectedLevel =
              productAccess.levels.find(({ level }) => level === getAccessLevel(productAccess)) ??
              NO_ACCESS_LEVEL;
            return (
              <div
                key={productAccess.key}
                onFocusCapture={() => setActiveProductKey(productAccess.key)}
                onPointerDown={() => setActiveProductKey(productAccess.key)}
                className={cn(
                  "flex flex-col gap-2 rounded-lg border p-3 transition-colors",
                  productAccess.key === activeProduct.key
                    ? "border-foreground/20 bg-container"
                    : "border-border"
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <p
                    id={`oauth-access-${productAccess.key}`}
                    className="text-sm font-medium text-foreground"
                  >
                    {productAccess.product}
                  </p>
                  <Badge variant={selectedLevel.badge.variant}>{selectedLevel.badge.label}</Badge>
                </div>
                <Select
                  value={selectedLevel.level}
                  disabled={isConsenting}
                  onValueChange={(level) =>
                    setAccessLevels((prev) => ({
                      ...prev,
                      [productAccess.key]: level
                    }))
                  }
                >
                  <SelectTrigger
                    className="w-full"
                    aria-labelledby={`oauth-access-${productAccess.key}`}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent position="popper" className="w-(--radix-select-trigger-width)">
                    {productAccess.levels.map(({ level, title, description }) => (
                      <SelectItem key={level} value={level} description={description}>
                        {title}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            );
          })}
        </div>
        <div className="flex flex-col gap-2 rounded-lg border border-border p-3.5">
          <p className="text-xs wrap-anywhere text-accent">
            What {clientName} can do in {activeProduct.product}{" "}
            <span className="text-foreground">
              ({grantedCount} of {capabilities.length})
            </span>
          </p>
          <ul aria-label={`What ${clientName} can do in ${activeProduct.product}`}>
            {capabilities.map(({ label, isGranted, isSensitive }) => (
              <li
                key={label}
                className={cn(
                  "flex min-h-7.5 items-center gap-2.5 text-sm",
                  isGranted ? "text-foreground" : "text-muted"
                )}
              >
                {isGranted ? (
                  <CheckIcon aria-hidden className="size-3.5 shrink-0 text-success" />
                ) : (
                  <XIcon aria-hidden className="size-3.5 shrink-0 text-muted" />
                )}
                <span className="sr-only">{isGranted ? "Allowed:" : "Not allowed:"}</span>
                <span className="min-w-0 flex-1">{label}</span>
                {isGranted && isSensitive && <Badge variant="warning">Sensitive</Badge>}
              </li>
            ))}
          </ul>
        </div>
      </div>
    );
  };

  return (
    <div className="flex h-dvh flex-col items-center overflow-y-auto bg-page px-4 py-10">
      <PageTitle title="Authorize Application" />
      <link rel="icon" href="/infisical.ico" />

      <Card
        className={cn(
          "my-auto w-full max-w-md shrink-0 gap-5 p-6 pt-7",
          requestedProducts.length > 0 && "md:max-w-3xl"
        )}
      >
        {renderHeader()}
        {renderDetails()}

        <div>
          {renderAccess()}
          <AnimatedCollapse isOpen={sensitiveGrants.length > 0} variant="subtle">
            <div className="pt-5">
              <Alert
                variant="warning"
                className="rounded-lg px-4 [&_[data-slot=alert-description]]:text-foreground"
              >
                <TriangleAlertIcon />
                <AlertTitle className="line-clamp-none wrap-anywhere">
                  {clientName} will have access to read{" "}
                  {sensitiveGrants.map(({ data }) => data).join(" and ")}
                </AlertTitle>
                {saferChoices.length > 0 && (
                  <AlertDescription>
                    Choose {saferChoices.join(" and ")} to keep {keptData} in Infisical.
                  </AlertDescription>
                )}
              </Alert>
            </div>
          </AnimatedCollapse>
        </div>

        {!isInfoPending && authorizeInfoError && (
          <Alert variant="danger">
            <AlertDescription>
              {(authorizeInfoError as { response?: { data?: { message?: string } } })?.response
                ?.data?.message || "This authorization request is invalid."}
            </AlertDescription>
          </Alert>
        )}
        {isRequestValidated && isSubOrganizationSession && (
          <Alert variant="danger">
            <AlertDescription>
              You can authorize {clientName} only from a parent organization. Switch to a parent
              organization to continue.
            </AlertDescription>
          </Alert>
        )}
        {isRequestValidated && isMcpTurnedOff && (
          <Alert variant="danger">
            <AlertDescription>
              MCP access is turned off for {organization?.name}. An organization admin can turn it
              back on in Organization Settings.
            </AlertDescription>
          </Alert>
        )}
        {isRequestValidated && isPkceMissing && (
          <Alert variant="danger">
            <AlertDescription>
              This application requires PKCE, but the authorization request is missing a code
              challenge. The application must initiate the request with PKCE enabled.
            </AlertDescription>
          </Alert>
        )}

        <div className="flex flex-col gap-3">
          <div className="grid grid-cols-[1fr_2fr] gap-2">
            <Button
              variant="outline"
              isFullWidth
              onClick={handleDeny}
              isDisabled={isConsenting || !isRequestValidated}
            >
              Deny
            </Button>
            <Button
              variant="org"
              isFullWidth
              className="min-w-0"
              onClick={handleAuthorize}
              isPending={isConsenting}
              isDisabled={
                isConsenting ||
                !isRequestValidated ||
                isPkceMissing ||
                isNothingGranted ||
                isSubOrganizationSession ||
                isMcpTurnedOff
              }
            >
              <span className="truncate">
                {authorizeInfo ? `Authorize ${clientName}` : "Authorize"}
              </span>
            </Button>
          </div>
          {isRequestValidated && isNothingGranted && (
            <p className="text-center text-xs text-accent">
              Choose an access level for at least one product to authorize {clientName}.
            </p>
          )}
        </div>
      </Card>
    </div>
  );
};
