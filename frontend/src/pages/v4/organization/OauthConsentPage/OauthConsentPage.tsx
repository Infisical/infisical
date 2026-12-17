import { useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger
} from "@infisical/cipher/ui/collapsible";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@infisical/cipher/ui/dropdown-menu";
import { Icon } from "@infisical/cipher/ui/icon";
import { Inset } from "@infisical/cipher/ui/inset";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { DataList } from "@infisical/cipher/ui/list";
import { RadioGroup, RadioGroupCard } from "@infisical/cipher/ui/radio-group";
import { Skeleton } from "@infisical/cipher/ui/skeleton";
import { Toaster } from "@infisical/cipher/ui/sonner";
import { Heading, Meta, StatusText, Text } from "@infisical/cipher/ui/text";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { QueryClientProvider } from "@tanstack/react-query";
import { useNavigate, useRouteContext, useSearch } from "@tanstack/react-router";
import { addSeconds, formatISO } from "date-fns";

import { SessionStorageKeys } from "@app/const";
import { SECRETS_MANAGEMENT_ACCESS_LEVELS } from "@app/helpers/oauthAccessLevels";
import type { TOauthAuthorizeInfo } from "@app/hooks/api/oauthClients/types";
import type { TOrgWithSubOrgs } from "@app/hooks/api/organization/queries";
import { getSsoEnforcementError } from "@app/pages/auth/SelectOrgPage/SelectOrg.utils";

import { errorMessage, failed } from "../../access/toast";
import { AuthPage } from "../../auth/components/AuthPage";
import { useV4Adapter, useV4Mode } from "../../data/adapters";
import { liveQueryClient } from "../../data/live-query-client";
import { v4Path } from "../../links";

const ROUTE = v4Path("/organization/oauth-consent");
const PAGE_TITLE = "Authorize Application";

// The user picks one access level per product rather than individual scopes. A level is offered when the application
// asked for the scope it is named by (`requires`), and only scopes the application asked for are ever granted.
const PRODUCT_ACCESS = [
  {
    key: "secrets-management",
    product: "Secrets Management",
    levels: SECRETS_MANAGEMENT_ACCESS_LEVELS,
    // A capability is granted when any one of its scopes is. The MCP tools accept read in place of describe.
    capabilities: [
      {
        label: "List projects, environments and folders",
        anyOf: ["secrets:describe", "secrets:read"]
      },
      { label: "See secret keys and metadata", anyOf: ["secrets:describe", "secrets:read"] },
      { label: "See insights, such as stale secrets", anyOf: ["secrets:describe", "secrets:read"] },
      { label: "See audit logs", anyOf: ["secrets:describe", "secrets:read"] },
      { label: "List dynamic secrets", anyOf: ["secrets:describe", "secrets:read"] },
      { label: "Read secret values", anyOf: ["secrets:read"], isSensitive: true },
      { label: "Create and change secrets", anyOf: ["secrets:write"], isSensitive: true },
      { label: "Delete secrets", anyOf: ["secrets:write"], isSensitive: true },
      {
        label: "Create, change and delete environments",
        anyOf: ["secrets:write"],
        isSensitive: true
      },
      { label: "Create, change and delete secret imports", anyOf: ["secrets:write"] },
      {
        label: "Create, change and delete dynamic secrets, and attach gateways to them",
        anyOf: ["secrets:write"],
        isSensitive: true
      },
      {
        label: "Create, renew and revoke dynamic secret leases",
        anyOf: ["secrets:write"],
        isSensitive: true
      },
      { label: "Create folders and projects", anyOf: ["secrets:write"] }
    ]
  } as const
];

type TProductAccess = (typeof PRODUCT_ACCESS)[number];
type TRequestedProduct = Omit<TProductAccess, "levels"> & {
  levels: TProductAccess["levels"][number][];
};

// Preselected when offered, least access first: reading secret values and writes are opted into.
const DEFAULT_LEVEL_ORDER = ["describe", "read", "full"];

const LEVEL_BADGE_TONE = { neutral: "soft", info: "info", warning: "warn" } as const;

// Long enough to pick an organization and pass its MFA or SSO before returning here.
const ORG_SWITCH_RETURN_TTL_SECONDS = 300;

const ProductAccess = ({
  productAccess,
  level,
  grantedScopes,
  clientName,
  onLevelChange
}: {
  productAccess: TRequestedProduct;
  level: string;
  grantedScopes: string[];
  clientName: string;
  onLevelChange: (level: string) => void;
}) => {
  const capabilities = productAccess.capabilities.map((capability) => ({
    label: capability.label,
    isSensitive: "isSensitive" in capability && capability.isSensitive,
    isGranted: capability.anyOf.some((scope) => grantedScopes.includes(scope))
  }));
  const grantedCount = capabilities.filter(({ isGranted }) => isGranted).length;
  const headingId = `oauth-access-${productAccess.key}`;

  return (
    <Stack gap={8}>
      <Inline justify="between" align="baseline">
        <Heading level={2} size="subsection" id={headingId}>
          {productAccess.product} access
        </Heading>
        <Meta mono={false}>Within your existing permissions</Meta>
      </Inline>
      <RadioGroup aria-labelledby={headingId} value={level} onValueChange={onLevelChange}>
        {productAccess.levels.map((option) => (
          <RadioGroupCard
            key={option.level}
            value={option.level}
            title={
              <Inline gap={8} align="center">
                {option.title}
                <Badge tone={LEVEL_BADGE_TONE[option.badge.variant]}>{option.badge.label}</Badge>
              </Inline>
            }
            description={option.description}
          />
        ))}
      </RadioGroup>
      <Collapsible>
        <CollapsibleTrigger asChild>
          <Button variant="ghost" size="sm" iconRight="chev-down">
            Review what {clientName} can do ({grantedCount} of {capabilities.length})
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <Inset>
            <ul aria-label={`What ${clientName} can do`}>
              <Stack gap={8}>
                {capabilities.map(({ label, isGranted, isSensitive }) => (
                  <li key={label}>
                    <Inline gap={8} align="center" wrap={false}>
                      <Icon
                        name={isGranted ? "check" : "x"}
                        label={isGranted ? "Allowed" : "Not allowed"}
                        className="shrink-0"
                      />
                      <Text muted={!isGranted} className="min-w-0 flex-1">
                        {label}
                      </Text>
                      {isGranted && isSensitive && <Badge tone="warn">Sensitive</Badge>}
                    </Inline>
                  </li>
                ))}
              </Stack>
            </ul>
          </Inset>
        </CollapsibleContent>
      </Collapsible>
    </Stack>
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
  const requestedProducts: TRequestedProduct[] = PRODUCT_ACCESS.map((productAccess) => ({
    ...productAccess,
    levels: productAccess.levels.filter(({ requires }) => requestedScopes.includes(requires))
  })).filter(({ levels }) => levels.length > 0);
  const getAccessLevel = ({ key, levels }: TRequestedProduct) =>
    accessLevels[key] ??
    DEFAULT_LEVEL_ORDER.find((level) => levels.some((offered) => offered.level === level)) ??
    levels[0].level;
  const getGrantedScopes = (productAccess: TRequestedProduct): string[] =>
    (
      productAccess.levels.find(({ level }) => level === getAccessLevel(productAccess))?.scopes ??
      []
    ).filter((scope) => requestedScopes.includes(scope));
  const productScopes = PRODUCT_ACCESS.flatMap(({ levels }) =>
    levels.flatMap(({ scopes }) => scopes)
  );
  const grantedScopes = [
    ...requestedProducts.flatMap(getGrantedScopes),
    ...requestedScopes.filter(
      (scope) => !productScopes.some((productScope) => productScope === scope)
    )
  ];
  const isNothingGranted = requestedScopes.length > 0 && grantedScopes.length === 0;
  const isGrantingSecretValues = grantedScopes.includes("secrets:read");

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

  const organizationValue = organization.isPending ? (
    <Skeleton width={80} />
  ) : (
    (organization.data?.name ?? "")
  );

  const renderDetails = (data: TOauthAuthorizeInfo) => (
    <Stack gap={8}>
      <DataList
        variant="props"
        items={[
          ...(isPublicClient
            ? [
                [
                  "Organization",
                  organizationValue,
                  {
                    action: switchableOrganizations.length ? (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button
                            variant="ghost"
                            size="xs"
                            disabledReason={
                              consent.isPending ? "Wait for the authorization to finish" : undefined
                            }
                          >
                            Switch
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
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
                    ) : undefined
                  }
                ] as const
              ]
            : []),
          ["Account", accountEmail] as const,
          [
            "Application",
            isPublicClient ? (
              <Inline gap={8} align="center" wrap={false}>
                <span className="min-w-0 truncate">{clientName}</span>
                <Badge tone="warn" reason="The application chose this name itself">
                  Self-reported
                </Badge>
              </Inline>
            ) : (
              clientName
            )
          ] as const,
          [
            "Redirects to",
            <Meta key="redirect" title={search.redirect_uri} className="break-all">
              {search.redirect_uri}
            </Meta>
          ] as const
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
      return requestedProducts.map((productAccess) => (
        <ProductAccess
          key={productAccess.key}
          productAccess={productAccess}
          level={getAccessLevel(productAccess)}
          grantedScopes={getGrantedScopes(productAccess)}
          clientName={clientName}
          onLevelChange={(level) =>
            setAccessLevels((prev) => ({ ...prev, [productAccess.key]: level }))
          }
        />
      ));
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
      title={info.data ? clientName : "Authorize application"}
      description={
        info.data
          ? "wants to access your Infisical organization and act on your behalf."
          : undefined
      }
    >
      <Stack gap={24}>
        {info.isPending && <Skeleton lines={4} />}
        {info.data && renderDetails(info.data)}
        {info.data && renderAccess(info.data)}
        {isGrantingSecretValues && (
          <Alert tone="warn">
            {clientName} will be able to read secret values. Choose Describe Only to keep secret
            values in Infisical.
          </Alert>
        )}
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
        <Inline gap={8} wrap={false}>
          <Button
            variant="outline"
            size="lg"
            className="flex-1"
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
            className="min-w-0 flex-2"
            onClick={handleAuthorize}
            loading={consent.isPending}
            disabledReason={authorizeReason}
            title={info.data ? `Authorize ${clientName}` : "Authorize"}
          >
            <span className="min-w-0 truncate">
              {info.data ? `Authorize ${clientName}` : "Authorize"}
            </span>
          </Button>
        </Inline>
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
