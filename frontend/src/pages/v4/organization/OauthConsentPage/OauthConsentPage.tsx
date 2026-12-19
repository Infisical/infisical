import { useState } from "react";
import { useIsMobile } from "@infisical/cipher/hooks/use-mobile";
import { Alert } from "@infisical/cipher/ui/alert";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@infisical/cipher/ui/dropdown-menu";
import { Halftone } from "@infisical/cipher/ui/halftone";
import { Icon } from "@infisical/cipher/ui/icon";
import { Inset } from "@infisical/cipher/ui/inset";
import { Grid, Inline, Stack } from "@infisical/cipher/ui/layout";
import { DataList } from "@infisical/cipher/ui/list";
import { Skeleton } from "@infisical/cipher/ui/skeleton";
import { Toaster } from "@infisical/cipher/ui/sonner";
import { Meta, StatusText, Text } from "@infisical/cipher/ui/text";
import { ToggleGroup, ToggleGroupItem } from "@infisical/cipher/ui/toggle-group";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { QueryClientProvider } from "@tanstack/react-query";
import { useNavigate, useRouteContext, useSearch } from "@tanstack/react-router";
import { addSeconds, formatISO } from "date-fns";

import { SessionStorageKeys } from "@app/const";
import {
  getProductCapabilities,
  getProductGrantedScopes,
  getRequestedProductAccess,
  NO_ACCESS_LEVEL,
  PRODUCT_ACCESS,
  TRequestedProductAccess
} from "@app/helpers/oauthAccessLevels";
import { getSsoEnforcementError } from "@app/helpers/ssoEnforcement";
import type { TOauthAuthorizeInfo } from "@app/hooks/api/oauthClients/types";
import type { TOrgWithSubOrgs } from "@app/hooks/api/organization/queries";
import { ProjectType } from "@app/hooks/api/projects/types";

import { errorMessage, failed } from "../../access/toast";
import { AuthPage } from "../../auth/components/AuthPage";
import { useV4Adapter, useV4Mode } from "../../data/adapters";
import { liveQueryClient } from "../../data/live-query-client";
import { v4Path } from "../../links";
import { productOf } from "../../shell/navigation";

const ROUTE = v4Path("/organization/oauth-consent");
const PAGE_TITLE = "Authorize Application";

// Long enough to pick an organization and pass its MFA or SSO before returning here.
const ORG_SWITCH_RETURN_TTL_SECONDS = 300;

const PREVIEW_TOOL_COUNT = 4;

const PRODUCT_TYPE: Record<string, ProjectType> = {
  "secrets-management": ProjectType.SecretManager,
  "certificate-manager": ProjectType.CertificateManager
};

const LEVEL_SUMMARY: Record<string, Record<string, string>> = {
  "secrets-management": {
    describe: "Names and metadata only. Secret values stay hidden.",
    read: "Names, metadata and secret values. No changes.",
    full: "Read, create, change and delete secrets, environments and dynamic secrets.",
    write:
      "Create, change and delete secrets, environments and dynamic secrets. Secret values stay hidden."
  },
  "certificate-manager": {
    read: "Certificates, authorities, profiles, policies and syncs. Private keys stay hidden.",
    full: "Read private keys; issue, renew, revoke and delete certificates; and manage authorities."
  }
};

const ProductAccess = ({
  productAccess,
  level,
  grantedScopes,
  clientName,
  isDisabled,
  onLevelChange
}: {
  productAccess: TRequestedProductAccess;
  level: string;
  grantedScopes: string[];
  clientName: string;
  isDisabled: boolean;
  onLevelChange: (level: string) => void;
}) => {
  const [isShowingAll, setIsShowingAll] = useState(false);
  const isMobile = useIsMobile();
  const capabilities = getProductCapabilities(productAccess, grantedScopes);
  const allowed = capabilities.filter(({ isGranted }) => isGranted);
  const shown = isShowingAll
    ? capabilities
    : [...allowed]
        .sort((a, b) => Number(b.isSensitive) - Number(a.isSensitive))
        .slice(0, PREVIEW_TOOL_COUNT);
  const isNoAccess = level === NO_ACCESS_LEVEL.level;
  const summaries = LEVEL_SUMMARY[productAccess.key];
  const isWriteOnly = level === "full" && !grantedScopes.some((scope) => scope.endsWith(":read"));
  const summary = (isWriteOnly ? summaries?.write : undefined) ?? summaries?.[level] ?? "";

  return (
    <Card
      backdrop={<Halftone seed={productAccess.key} tone="accent" bounds="header" width={160} />}
      title={
        <Inline gap={8} align="center" wrap={false}>
          <Icon name={productOf(PRODUCT_TYPE[productAccess.key]).icon} size={16} />
          {productAccess.product}
        </Inline>
      }
    >
      <Stack gap={12}>
        <ToggleGroup
          type="single"
          width="full"
          orientation={isMobile ? "vertical" : "horizontal"}
          aria-label={`${productAccess.product} access`}
          value={level}
          disabled={isDisabled}
          onValueChange={(value) => {
            if (value) onLevelChange(value);
          }}
        >
          {productAccess.levels.map((option) => (
            <ToggleGroupItem key={option.level} value={option.level}>
              {option.title}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <Text muted>
          {isNoAccess ? `${clientName} can't use ${productAccess.product}.` : summary}
        </Text>
        {!isNoAccess && (
          <Inset>
            <Stack gap={12}>
              <Inline justify="between" align="center">
                <Meta mono={false}>What {clientName} can do</Meta>
                <Button
                  variant="link"
                  size="sm"
                  aria-expanded={isShowingAll}
                  onClick={() => setIsShowingAll((value) => !value)}
                >
                  {isShowingAll ? "Show less" : "See all"}
                </Button>
              </Inline>
              <ul aria-label={`What ${clientName} can do in ${productAccess.product}`}>
                <Grid columns={2} gap={8}>
                  {shown.map(({ label, isGranted, isSensitive }) => (
                    <li key={label}>
                      <Inline gap={8} align="center" wrap={false}>
                        <StatusText
                          tone={isGranted ? "ok" : "neutral"}
                          icon={isGranted ? "check" : "x"}
                        >
                          <span className="sr-only">{isGranted ? "Allowed:" : "Not allowed:"}</span>
                          {label}
                        </StatusText>
                        {isGranted && isSensitive && <Badge tone="warn">Sensitive</Badge>}
                      </Inline>
                    </li>
                  ))}
                </Grid>
              </ul>
            </Stack>
          </Inset>
        )}
      </Stack>
    </Card>
  );
};

const RegisteredClientScopes = ({ info }: { info: TOauthAuthorizeInfo }) => (
  <ul aria-label="Requested access">
    <Stack gap={12}>
      {info.requestedScopes.map(({ scope, description }) => (
        <li key={scope}>
          <Inline gap={8} align="start" wrap={false}>
            <Icon name="check-c" className="mt-0.5 shrink-0" />
            <Stack gap={2} className="min-w-0">
              <Text className="break-words">{description}</Text>
              <Meta mono className="break-all">
                {scope}
              </Meta>
            </Stack>
          </Inline>
        </li>
      ))}
    </Stack>
  </ul>
);

const OauthConsent = () => {
  const mode = useV4Mode();
  const sso = useV4Adapter("sso");
  const org = useV4Adapter("org");
  const navigate = useNavigate();
  const search = useSearch({ from: ROUTE });
  const { organizationId, accountEmail } = useRouteContext({ from: ROUTE });
  const [isRedirecting, setIsRedirecting] = useState(false);
  const [accessLevels, setAccessLevels] = useState<Record<string, string>>({});
  const info = sso.useOauthAuthorizeInfo(
    search.client_id,
    search.redirect_uri,
    search.scope,
    search.resource
  );
  const consent = sso.useOauthConsent();

  // A public client is granted the organization the user is signed in to, so name it. A registered client is granted
  // the organization it belongs to, which this page does not know.
  const isPublicClient = Boolean(info.data?.publicClientHost);
  const organization = org.useOrganization(isPublicClient ? (organizationId ?? "") : "");
  const userOrganizations = org.useOrganizationsWithSubOrgs();
  const switchableOrganizations = isPublicClient
    ? (userOrganizations.data ?? []).filter(({ id }) => id !== organizationId)
    : [];
  // The backend refuses consent for a public client from a sub-organization session, so the switcher offers only
  // parent organizations, and a request opened from a sub-organization must switch before it can be authorized.
  const isSubOrganizationSession =
    isPublicClient &&
    Boolean(organization.data?.rootOrgId) &&
    organization.data?.id !== organization.data?.rootOrgId;
  // A public client can only be granted the MCP server, which the backend refuses while the organization has it off.
  const isMcpTurnedOff = isPublicClient && organization.data?.mcpEnabled === false;

  const requestedScopes = (info.data?.requestedScopes ?? []).map(({ scope }) => scope);
  const requestedProducts = getRequestedProductAccess(requestedScopes);
  const getAccessLevel = ({ key }: TRequestedProductAccess) =>
    accessLevels[key] ?? NO_ACCESS_LEVEL.level;
  const getGrantedScopes = (productAccess: TRequestedProductAccess): string[] =>
    getProductGrantedScopes(productAccess, getAccessLevel(productAccess), requestedScopes);
  const productScopes: string[] = PRODUCT_ACCESS.flatMap(({ levels }) =>
    levels.flatMap(({ scopes }) => scopes)
  );
  const grantedScopes = [
    ...requestedProducts.flatMap(getGrantedScopes),
    ...requestedScopes.filter((scope) => !productScopes.includes(scope))
  ];
  const isNothingGranted = requestedScopes.length > 0 && grantedScopes.length === 0;
  const isGrantingSecretValues = grantedScopes.includes("secrets:read");
  const isGrantingPrivateKeys = grantedScopes.includes("certificate-manager:write");
  const getSaferLevelLabel = (productKey: string, saferLevel: "describe" | "read") =>
    requestedProducts
      .find(({ key }) => key === productKey)
      ?.levels.find(({ level }) => level === saferLevel)?.title;
  const secretValuesFallback = getSaferLevelLabel("secrets-management", "describe");
  const privateKeysFallback = getSaferLevelLabel("certificate-manager", "read");
  const sensitiveGrants = [
    ...(isGrantingSecretValues
      ? [
          {
            data: "secret values",
            choice: secretValuesFallback && `${secretValuesFallback} for Secrets Management`
          }
        ]
      : []),
    ...(isGrantingPrivateKeys
      ? [
          {
            data: "certificate private keys",
            choice: privateKeysFallback && `${privateKeysFallback} for Certificate Manager`
          }
        ]
      : [])
  ];
  const saferChoices = sensitiveGrants.flatMap(({ choice }) => (choice ? [choice] : []));
  const keptData =
    saferChoices.length === sensitiveGrants.length
      ? "them"
      : sensitiveGrants.flatMap(({ data, choice }) => (choice ? [data] : [])).join(" and ");

  // The backend validates the client and redirect URI when it returns authorize info. Until then
  // the redirect_uri in the URL is untrusted, so Deny must not follow it (open redirect).
  const isRequestValidated = !info.isPending && Boolean(info.data) && !info.error;
  const isPkceMissing = Boolean(info.data?.requirePkce) && !search.code_challenge;
  const clientName = info.data?.clientName ?? "Application";
  const invalidReason = info.isPending
    ? "Checking the authorization request"
    : "This authorization request is invalid";

  const handleAuthorize = async () => {
    try {
      const { callbackUrl } = await consent.mutateAsync({
        clientId: search.client_id,
        redirectUri: search.redirect_uri,
        state: search.state,
        codeChallenge: search.code_challenge,
        codeChallengeMethod: search.code_challenge_method,
        scope: requestedScopes.length ? grantedScopes.join(" ") : search.scope,
        resource: search.resource
      });
      setIsRedirecting(true);
      if (mode === "live") window.location.href = callbackUrl;
    } catch (error) {
      failed("Failed to authorize application", error);
    }
  };

  const handleDeny = () => {
    if (!isRequestValidated || mode !== "live") return;
    const denyUrl = new URL(search.redirect_uri);
    denyUrl.searchParams.set("error", "access_denied");
    if (search.state) denyUrl.searchParams.set("state", search.state);
    window.location.href = denyUrl.toString();
  };

  // The organization picker selects `org_id` as it loads, which issues a session token for that organization (after
  // MFA when required) and then returns to the stored URL. SSO enforcement is checked first because it would open the
  // picker's full list instead.
  const handleSwitchOrganization = (targetOrganization: TOrgWithSubOrgs) => {
    const ssoEnforcementError = getSsoEnforcementError(targetOrganization);
    if (ssoEnforcementError) {
      failed(ssoEnforcementError);
      return;
    }
    if (mode !== "live") return;
    sessionStorage.setItem(
      SessionStorageKeys.ORG_LOGIN_SUCCESS_REDIRECT_URL,
      JSON.stringify({
        expiry: formatISO(addSeconds(new Date(), ORG_SWITCH_RETURN_TTL_SECONDS)),
        data: window.location.href
      })
    );
    navigate({
      to: v4Path("/login/select-organization"),
      search: { org_id: targetOrganization.id }
    });
  };

  if (isRedirecting) {
    return (
      <AuthPage variant="focused" pageTitle={PAGE_TITLE} title="Authorization successful">
        <StatusText size="md" loading>
          Redirecting back to the application
        </StatusText>
      </AuthPage>
    );
  }

  let authorizeReason: string | undefined;
  if (!isRequestValidated) authorizeReason = invalidReason;
  else if (isPkceMissing) authorizeReason = "The request has no PKCE code challenge";
  else if (isSubOrganizationSession) authorizeReason = "Switch to a parent organization first";
  else if (isMcpTurnedOff) authorizeReason = "MCP access is turned off for this organization";
  else if (isNothingGranted) authorizeReason = "Choose an access level";

  const organizationName = isPublicClient ? organization.data?.name : undefined;
  const switchOrganization = switchableOrganizations.length ? (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="link"
          disabledReason={consent.isPending ? "Wait for the authorization to finish" : undefined}
        >
          Switch organization
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {switchableOrganizations.map((switchableOrganization) => (
          <DropdownMenuItem
            key={switchableOrganization.id}
            onSelect={() => handleSwitchOrganization(switchableOrganization)}
          >
            {switchableOrganization.name}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null;

  const renderDetails = (data: TOauthAuthorizeInfo) => (
    <Stack gap={8}>
      <DataList
        variant="props"
        items={[
          [
            "Returns to",
            <Meta key="redirect" title={search.redirect_uri} className="break-all">
              {search.redirect_uri}
            </Meta>
          ] as const,
          ["Access expiry", "Until you revoke this session"] as const
        ]}
      />
      {isPublicClient ? (
        <Meta mono={false}>
          Infisical can&apos;t verify this app&apos;s name, which {data.publicClientHost} provides.
          Continue only if you started this sign-in from {clientName}.
        </Meta>
      ) : (
        data.clientDescription && (
          <Text muted className="break-words">
            {data.clientDescription}
          </Text>
        )
      )}
    </Stack>
  );

  const renderAccess = (data: TOauthAuthorizeInfo) => {
    if (requestedProducts.length > 0) {
      return (
        <>
          {requestedProducts.map((productAccess) => (
            <ProductAccess
              key={productAccess.key}
              productAccess={productAccess}
              level={getAccessLevel(productAccess)}
              grantedScopes={getGrantedScopes(productAccess)}
              clientName={clientName}
              isDisabled={consent.isPending}
              onLevelChange={(level) =>
                setAccessLevels((prev) => ({ ...prev, [productAccess.key]: level }))
              }
            />
          ))}
          <Text muted>
            {clientName} acts on your behalf, limited to your Infisical permissions.
          </Text>
        </>
      );
    }
    return (
      <Stack gap={12}>
        <Text muted>
          {data.requestedScopes.length
            ? `${clientName} will get this access on your behalf, limited to your Infisical permissions, until you revoke its session.`
            : `${clientName} will be able to act on your behalf with your Infisical permissions until you revoke its session.`}
        </Text>
        {data.requestedScopes.length > 0 && <RegisteredClientScopes info={data} />}
      </Stack>
    );
  };

  return (
    <AuthPage
      variant="focused"
      pageTitle={PAGE_TITLE}
      wide={requestedProducts.length > 0}
      title={
        info.data
          ? `Authorize ${clientName}${organizationName ? ` for ${organizationName}` : ""}`
          : "Authorize application"
      }
      description={
        info.data ? (
          <span className="flex flex-wrap items-center gap-3">
            <span>
              On behalf of <span className="text-foreground">{accountEmail}</span>
            </span>
            {switchOrganization}
          </span>
        ) : undefined
      }
    >
      <Stack gap={24}>
        {info.isPending && <Skeleton lines={4} />}
        {info.data && renderAccess(info.data)}
        {sensitiveGrants.length > 0 && (
          <Alert
            tone="warn"
            title={`${clientName} will be able to read ${sensitiveGrants.map(({ data }) => data).join(" and ")}`}
          >
            {saferChoices.length > 0 &&
              `To keep ${keptData} in Infisical, choose ${saferChoices.join(" and ")}.`}
          </Alert>
        )}
        {info.data && renderDetails(info.data)}
        {!info.isPending && Boolean(info.error) && (
          <Alert
            tone="bad"
            title={errorMessage(info.error) ?? "This authorization request is invalid."}
          />
        )}
        {isRequestValidated && isSubOrganizationSession && (
          <Alert tone="bad">
            You can authorize {clientName} only from a parent organization. Switch to a parent
            organization to continue.
          </Alert>
        )}
        {isRequestValidated && isMcpTurnedOff && (
          <Alert tone="bad">
            MCP access is turned off for {organization.data?.name}. An organization admin can turn
            it back on in Organization Settings.
          </Alert>
        )}
        {isRequestValidated && isPkceMissing && (
          <Alert tone="bad" title="This application requires PKCE">
            The authorization request has no code challenge. The application must start the request
            with PKCE enabled.
          </Alert>
        )}
        <Grid columns={2} gap={8}>
          <Button
            variant="outline"
            size="lg"
            className="w-full"
            onClick={handleDeny}
            disabledReason={
              (consent.isPending && "Wait for the authorization to finish") ||
              (!isRequestValidated && invalidReason) ||
              undefined
            }
          >
            Deny
          </Button>
          <Button
            variant="accent"
            size="lg"
            className="w-full min-w-0"
            onClick={handleAuthorize}
            loading={consent.isPending}
            disabledReason={authorizeReason}
            title={info.data ? `Authorize ${clientName}` : "Authorize"}
          >
            <span className="min-w-0 truncate">
              {info.data ? `Authorize ${clientName}` : "Authorize"}
            </span>
          </Button>
        </Grid>
      </Stack>
    </AuthPage>
  );
};

export const OauthConsentPage = () => (
  <QueryClientProvider client={liveQueryClient}>
    <TooltipProvider>
      <OauthConsent />
    </TooltipProvider>
    <Toaster />
  </QueryClientProvider>
);
