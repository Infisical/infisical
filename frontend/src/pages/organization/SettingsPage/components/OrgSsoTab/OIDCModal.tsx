import { useEffect, useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { EyeIcon, EyeOffIcon, Trash2 } from "lucide-react";
import { z } from "zod";

import { createNotification } from "@app/components/notifications";
import { OrgPermissionCan } from "@app/components/permissions";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
  Badge,
  Button,
  Code,
  DocumentationLinkBadge,
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  FieldTitle,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Sheet,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  Tabs,
  TabsList,
  TabsTrigger,
  TagsInput,
  Toggle
} from "@app/components/v3";
import { OrgPermissionSsoActions, OrgPermissionSubjects, useOrganization } from "@app/context";
import { isInfisicalCloud } from "@app/helpers/platform";
import { useToggle } from "@app/hooks";
import { useGetOIDCConfig } from "@app/hooks/api";
import {
  useCreateOIDCConfig,
  useDeleteOIDCConfig,
  useUpdateOIDCConfig
} from "@app/hooks/api/oidcConfig/mutations";
import { OIDCJWTSignatureAlgorithm } from "@app/hooks/api/oidcConfig/types";
import { SsoMfaTrust } from "@app/hooks/api/organization/types";
import { UsePopUpState } from "@app/hooks/usePopUp";

import { FormSection, rejectDuplicateTag } from "./SsoFormSection";

enum ConfigurationType {
  CUSTOM = "custom",
  DISCOVERY_URL = "discoveryURL"
}

const SCOPE_PATTERN = /^[\x21\x23-\x5B\x5D-\x7E]+$/;
const SCOPE_ERROR = "A scope can't contain spaces, double quotes or backslashes";

const validateScopeTag = (tag: string, existing: string[]) => {
  if (!SCOPE_PATTERN.test(tag)) return SCOPE_ERROR;
  return rejectDuplicateTag(tag, existing);
};

const normalizeScopes = (scopes: string[] | null | undefined) =>
  [...new Set((scopes ?? []).map((scope) => scope.trim()).filter(Boolean))].sort().join(" ");

type Props = {
  popUp: UsePopUpState<["addOIDC"]>;
  handlePopUpClose: (popUpName: keyof UsePopUpState<["addOIDC"]>) => void;
  handlePopUpToggle: (popUpName: keyof UsePopUpState<["addOIDC"]>, state?: boolean) => void;
  hideDelete?: boolean;
};

const schema = z
  .object({
    configurationType: z.string(),
    issuer: z.string().optional(),
    discoveryURL: z.string().optional(),
    authorizationEndpoint: z.string().optional(),
    jwksUri: z.string().optional(),
    tokenEndpoint: z.string().optional(),
    userinfoEndpoint: z.string().optional(),
    clientId: z.string().min(1, "Client ID is required"),
    clientSecret: z.string().optional(),
    allowedEmailDomains: z.string().optional(),
    jwtSignatureAlgorithm: z.nativeEnum(OIDCJWTSignatureAlgorithm).optional(),
    mfaClaimName: z
      .string()
      .trim()
      .min(1, "Claim name is required")
      .max(128, "Claim name is too long")
      .default("amr"),
    mfaAmrValues: z
      .array(z.string().trim().min(1).max(64, "Value is too long"))
      .max(20, "At most 20 values")
      .optional(),
    trustAssertedEmails: z.boolean().default(false),
    groupsClaimName: z.string().trim().max(128, "Claim name is too long").default("groups"),
    additionalScopes: z
      .array(
        z.string().trim().min(1).max(128, "Scope is too long").regex(SCOPE_PATTERN, SCOPE_ERROR)
      )
      .max(20, "At most 20 scopes")
      .optional()
  })
  .superRefine((data, ctx) => {
    if (data.configurationType === ConfigurationType.CUSTOM) {
      if (!data.issuer) {
        ctx.addIssue({
          path: ["issuer"],
          message: "Issuer is required",
          code: z.ZodIssueCode.custom
        });
      }
      if (!data.authorizationEndpoint) {
        ctx.addIssue({
          path: ["authorizationEndpoint"],
          message: "Authorization endpoint is required",
          code: z.ZodIssueCode.custom
        });
      }
      if (!data.jwksUri) {
        ctx.addIssue({
          path: ["jwksUri"],
          message: "JWKS URI is required",
          code: z.ZodIssueCode.custom
        });
      }
      if (!data.tokenEndpoint) {
        ctx.addIssue({
          path: ["tokenEndpoint"],
          message: "Token endpoint is required",
          code: z.ZodIssueCode.custom
        });
      }
      if (!data.userinfoEndpoint) {
        ctx.addIssue({
          path: ["userinfoEndpoint"],
          message: "Userinfo endpoint is required",
          code: z.ZodIssueCode.custom
        });
      }
    } else if (!data.discoveryURL) {
      ctx.addIssue({
        path: ["discoveryURL"],
        message: "Discovery URL is required",
        code: z.ZodIssueCode.custom
      });
    }
  });

export type OIDCFormData = z.infer<typeof schema>;

export const OIDCModal = ({ popUp, handlePopUpClose, handlePopUpToggle, hideDelete }: Props) => {
  const { currentOrg } = useOrganization();

  const { mutateAsync: createMutateAsync, isPending: createIsLoading } = useCreateOIDCConfig();
  const { mutateAsync: updateMutateAsync, isPending: updateIsLoading } = useUpdateOIDCConfig();
  const { mutateAsync: deleteMutateAsync, isPending: deleteIsLoading } = useDeleteOIDCConfig();
  const [isDeletePopupOpen, setIsDeletePopupOpen] = useToggle(false);
  const [isClientSecretRevealed, setIsClientSecretRevealed] = useState(false);
  const [amrValueTagError, setAmrValueTagError] = useState<string | null>(null);
  const [scopeTagError, setScopeTagError] = useState<string | null>(null);
  const isCloud = isInfisicalCloud();

  const { data } = useGetOIDCConfig(currentOrg?.id ?? "");

  const { control, handleSubmit, reset, setError, watch } = useForm<OIDCFormData>({
    resolver: zodResolver(schema),
    defaultValues: {
      configurationType: ConfigurationType.DISCOVERY_URL,
      mfaClaimName: "amr",
      mfaAmrValues: [],
      trustAssertedEmails: false,
      groupsClaimName: "groups",
      additionalScopes: []
    }
  });

  const configurationTypeValue = watch("configurationType");

  const handleOidcDelete = async () => {
    if (!currentOrg) return;
    await deleteMutateAsync({ organizationId: currentOrg.id });
    setIsDeletePopupOpen.off();
    reset();
    handlePopUpClose("addOIDC");

    createNotification({
      text: "Successfully deleted OIDC configuration.",
      type: "success"
    });
  };

  // The stored secret never returns to the form; a blank field on update keeps it. reset() rather than
  // setValue() makes these the form's defaults, so discarding edits restores the saved config.
  useEffect(() => {
    if (data) {
      reset({
        issuer: data.issuer,
        authorizationEndpoint: data.authorizationEndpoint,
        jwksUri: data.jwksUri,
        tokenEndpoint: data.tokenEndpoint,
        userinfoEndpoint: data.userinfoEndpoint,
        discoveryURL: data.discoveryURL,
        clientId: data.clientId,
        clientSecret: "",
        allowedEmailDomains: data.allowedEmailDomains ?? "",
        configurationType: data.configurationType,
        jwtSignatureAlgorithm: data.jwtSignatureAlgorithm,
        mfaClaimName: data.mfaClaimName || "amr",
        mfaAmrValues: data.mfaAmrValues ?? [],
        trustAssertedEmails: data.trustAssertedEmails ?? false,
        groupsClaimName: data.groupsClaimName || "groups",
        additionalScopes: data.additionalScopes ?? []
      });
    }
  }, [data]);

  const isExistingConfig = Boolean(data?.isActive);
  const hasStoredSecret = Boolean(data?.clientSecret);

  const discardEdits = () => {
    reset();
    setAmrValueTagError(null);
    setScopeTagError(null);
  };

  const onOIDCModalSubmit = async ({
    issuer,
    authorizationEndpoint,
    allowedEmailDomains,
    jwksUri,
    tokenEndpoint,
    userinfoEndpoint,
    configurationType,
    discoveryURL,
    clientId,
    clientSecret,
    jwtSignatureAlgorithm,
    mfaClaimName,
    mfaAmrValues,
    trustAssertedEmails,
    groupsClaimName,
    additionalScopes
  }: OIDCFormData) => {
    if (!currentOrg) return;

    const mfaSignal = {
      mfaClaimName,
      mfaAmrValues: mfaAmrValues && mfaAmrValues.length > 0 ? mfaAmrValues : null
    };
    const trustSignal = isCloud ? {} : { trustAssertedEmails };
    const groupsSignal = { groupsClaimName: groupsClaimName.trim() || "groups" };
    const payload = {
      issuer,
      configurationType,
      discoveryURL,
      authorizationEndpoint,
      allowedEmailDomains,
      jwksUri,
      tokenEndpoint,
      userinfoEndpoint,
      clientId,
      isActive: true,
      organizationId: currentOrg.id,
      jwtSignatureAlgorithm,
      additionalScopes: additionalScopes && additionalScopes.length > 0 ? additionalScopes : null,
      ...mfaSignal,
      ...trustSignal,
      ...groupsSignal
    };

    const isConnectionUnchanged =
      data?.isActive &&
      !clientSecret &&
      configurationType === data.configurationType &&
      (issuer ?? "") === (data.issuer ?? "") &&
      (discoveryURL ?? "") === (data.discoveryURL ?? "") &&
      (authorizationEndpoint ?? "") === (data.authorizationEndpoint ?? "") &&
      (jwksUri ?? "") === (data.jwksUri ?? "") &&
      (tokenEndpoint ?? "") === (data.tokenEndpoint ?? "") &&
      (userinfoEndpoint ?? "") === (data.userinfoEndpoint ?? "") &&
      (allowedEmailDomains ?? "") === (data.allowedEmailDomains ?? "") &&
      clientId === data.clientId &&
      jwtSignatureAlgorithm === data.jwtSignatureAlgorithm &&
      normalizeScopes(additionalScopes) === normalizeScopes(data.additionalScopes);

    // Switching providers keeps the row but blanks its secret, so an existing row is not proof one is stored.
    if (!hasStoredSecret && !clientSecret) {
      setError("clientSecret", { message: "Client Secret is required" });
      return;
    }

    if (!data) {
      await createMutateAsync({ ...payload, clientSecret: clientSecret as string });
    } else if (isConnectionUnchanged) {
      await updateMutateAsync({
        organizationId: currentOrg.id,
        ...mfaSignal,
        ...trustSignal,
        ...groupsSignal
      });
    } else {
      await updateMutateAsync({ ...payload, ...(clientSecret ? { clientSecret } : {}) });
    }

    handlePopUpClose("addOIDC");
    setAmrValueTagError(null);
    setScopeTagError(null);

    createNotification({
      text: `Successfully ${data?.isActive ? "updated" : "added"} OIDC SSO configuration`,
      type: "success"
    });
  };

  const isPending = createIsLoading || updateIsLoading || deleteIsLoading;
  const isMfaSignalInUse = currentOrg?.ssoMfaTrust === SsoMfaTrust.Signal;

  const urlField = (
    name: "issuer" | "authorizationEndpoint" | "tokenEndpoint" | "jwksUri" | "userinfoEndpoint",
    label: string,
    placeholder: string
  ) => (
    <Controller
      control={control}
      name={name}
      render={({ field, fieldState: { error } }) => (
        <Field>
          <FieldLabel htmlFor={`oidc-${name}`}>{label}</FieldLabel>
          <Input
            id={`oidc-${name}`}
            placeholder={placeholder}
            autoComplete="off"
            isError={Boolean(error)}
            {...field}
          />
          <FieldError>{error?.message}</FieldError>
        </Field>
      )}
    />
  );

  return (
    <>
      <Sheet
        open={popUp?.addOIDC?.isOpen}
        onOpenChange={(isOpen) => {
          handlePopUpToggle("addOIDC", isOpen);
          discardEdits();
          setIsClientSecretRevealed(false);
        }}
      >
        <SheetContent className="sm:max-w-xl" isPending={isPending}>
          <form onSubmit={handleSubmit(onOIDCModalSubmit)} className="flex h-full min-h-0 flex-col">
            <SheetHeader>
              <SheetTitle className="flex items-center gap-x-2">
                Manage OIDC Configuration
                <DocumentationLinkBadge href="https://infisical.com/docs/integrations/user-authentication" />
              </SheetTitle>
            </SheetHeader>
            <div className="thin-scrollbar flex-1 overflow-y-auto">
              <FormSection
                title="Identity Provider"
                description="How Infisical locates your IdP's OIDC endpoints."
              >
                <Controller
                  control={control}
                  name="configurationType"
                  render={({ field: { onChange, value } }) => (
                    <Field>
                      <FieldLabel>Configuration Type</FieldLabel>
                      <Tabs value={value} onValueChange={onChange}>
                        <TabsList
                          variant="filled"
                          aria-label="Configuration type"
                          className="w-full"
                        >
                          <TabsTrigger value={ConfigurationType.DISCOVERY_URL}>
                            Discovery URL
                          </TabsTrigger>
                          <TabsTrigger value={ConfigurationType.CUSTOM}>
                            Custom Endpoints
                          </TabsTrigger>
                        </TabsList>
                      </Tabs>
                    </Field>
                  )}
                />
                {configurationTypeValue === ConfigurationType.DISCOVERY_URL && (
                  <Controller
                    control={control}
                    name="discoveryURL"
                    render={({ field, fieldState: { error } }) => (
                      <Field>
                        <FieldLabel htmlFor="oidc-discovery-url">Discovery Document URL</FieldLabel>
                        <Input
                          id="oidc-discovery-url"
                          placeholder="https://idp.example.com/.well-known/openid-configuration"
                          autoComplete="off"
                          isError={Boolean(error)}
                          {...field}
                        />
                        <FieldError>{error?.message}</FieldError>
                      </Field>
                    )}
                  />
                )}
                {configurationTypeValue === ConfigurationType.CUSTOM && (
                  <>
                    {urlField("issuer", "Issuer", "https://idp.example.com")}
                    {urlField(
                      "authorizationEndpoint",
                      "Authorization Endpoint",
                      "https://idp.example.com/authorize"
                    )}
                    {urlField("tokenEndpoint", "Token Endpoint", "https://idp.example.com/token")}
                    {urlField("jwksUri", "JWKS URI", "https://idp.example.com/jwks")}
                    {urlField(
                      "userinfoEndpoint",
                      "Userinfo Endpoint",
                      "https://idp.example.com/userinfo"
                    )}
                  </>
                )}
                <Controller
                  control={control}
                  defaultValue={OIDCJWTSignatureAlgorithm.RS256}
                  name="jwtSignatureAlgorithm"
                  render={({ field: { onChange, value }, fieldState: { error } }) => (
                    <Field>
                      <FieldLabel htmlFor="oidc-jwt-algorithm">JWT Signature Algorithm</FieldLabel>
                      <Select value={value} onValueChange={onChange}>
                        <SelectTrigger
                          id="oidc-jwt-algorithm"
                          className="w-full"
                          isError={Boolean(error)}
                        >
                          <SelectValue placeholder="Select algorithm" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={OIDCJWTSignatureAlgorithm.RS256}>RS256</SelectItem>
                          <SelectItem value={OIDCJWTSignatureAlgorithm.RS512}>RS512</SelectItem>
                          <SelectItem value={OIDCJWTSignatureAlgorithm.HS256}>HS256</SelectItem>
                          <SelectItem value={OIDCJWTSignatureAlgorithm.EDDSA}>EdDSA</SelectItem>
                        </SelectContent>
                      </Select>
                      <FieldError>{error?.message}</FieldError>
                    </Field>
                  )}
                />
              </FormSection>

              <FormSection
                title="Client Credentials"
                description="From the OIDC client you registered for Infisical in your IdP."
              >
                <Controller
                  control={control}
                  name="clientId"
                  render={({ field, fieldState: { error } }) => (
                    <Field>
                      <FieldLabel htmlFor="oidc-client-id">Client ID</FieldLabel>
                      <Input
                        id="oidc-client-id"
                        className="font-mono"
                        placeholder="infisical-web"
                        autoComplete="off"
                        isError={Boolean(error)}
                        {...field}
                      />
                      <FieldError>{error?.message}</FieldError>
                    </Field>
                  )}
                />
                <Controller
                  control={control}
                  name="clientSecret"
                  render={({ field, fieldState: { error } }) => (
                    <Field>
                      <FieldLabel htmlFor="oidc-client-secret">Client Secret</FieldLabel>
                      <InputGroup>
                        <InputGroupInput
                          id="oidc-client-secret"
                          type={isClientSecretRevealed ? "text" : "password"}
                          placeholder={
                            hasStoredSecret
                              ? "Stored. Enter a new value to replace it."
                              : "Client Secret"
                          }
                          autoComplete="new-password"
                          isError={Boolean(error)}
                          {...field}
                        />
                        <InputGroupAddon align="inline-end">
                          <InputGroupButton
                            aria-label={
                              isClientSecretRevealed ? "Hide client secret" : "Show client secret"
                            }
                            onClick={() => setIsClientSecretRevealed((previous) => !previous)}
                          >
                            {isClientSecretRevealed ? <EyeOffIcon /> : <EyeIcon />}
                          </InputGroupButton>
                        </InputGroupAddon>
                      </InputGroup>
                      {hasStoredSecret && (
                        <FieldDescription>Leave blank to keep the current secret.</FieldDescription>
                      )}
                      <FieldError>{error?.message}</FieldError>
                    </Field>
                  )}
                />
              </FormSection>

              <FormSection
                title="Access"
                description="Limit which users can sign in through this IdP."
              >
                <Controller
                  control={control}
                  name="allowedEmailDomains"
                  render={({ field, fieldState: { error } }) => (
                    <Field>
                      <FieldLabel htmlFor="oidc-allowed-domains">
                        Allowed Email Domains (Optional)
                      </FieldLabel>
                      <Input
                        id="oidc-allowed-domains"
                        placeholder="infisical.com, *.google.com"
                        autoComplete="off"
                        isError={Boolean(error)}
                        {...field}
                      />
                      <FieldDescription>
                        Any domain is allowed if empty. Supports wildcards, e.g. *.example.com.
                      </FieldDescription>
                      <FieldError>{error?.message}</FieldError>
                    </Field>
                  )}
                />
                {!isCloud && (
                  <Controller
                    control={control}
                    name="trustAssertedEmails"
                    render={({ field: { value, onChange } }) => (
                      <Field orientation="horizontal">
                        <FieldContent>
                          <FieldTitle>Trust email addresses from this identity provider</FieldTitle>
                          <FieldDescription>
                            New members signing in through OIDC skip the email verification code, so
                            OIDC works without SMTP. Turn this on only if your identity provider
                            verifies every email address it sends.
                          </FieldDescription>
                        </FieldContent>
                        <Toggle
                          id="oidc-trust-asserted-emails"
                          variant="org"
                          checked={value}
                          onCheckedChange={onChange}
                        />
                      </Field>
                    )}
                  />
                )}
              </FormSection>

              <FormSection
                title="MFA Signal"
                description="Read when Trust IdP MFA is on, to decide whether to skip the Infisical MFA prompt."
                badge={isMfaSignalInUse ? <Badge variant="success">In Use</Badge> : undefined}
              >
                <Controller
                  control={control}
                  name="mfaClaimName"
                  render={({ field, fieldState: { error } }) => (
                    <Field>
                      <FieldLabel htmlFor="oidc-mfa-claim-name">MFA Claim Name</FieldLabel>
                      <Input
                        id="oidc-mfa-claim-name"
                        className="font-mono"
                        placeholder="amr"
                        autoComplete="off"
                        isError={Boolean(error)}
                        {...field}
                      />
                      <FieldDescription>
                        ID token claim listing the authentication methods the user completed.
                      </FieldDescription>
                      <FieldError>{error?.message}</FieldError>
                    </Field>
                  )}
                />
                <Controller
                  control={control}
                  name="mfaAmrValues"
                  render={({ field: { value, onChange }, fieldState: { error } }) => (
                    <Field>
                      <FieldLabel htmlFor="oidc-mfa-amr-values">
                        Additional MFA Claim Values (Optional)
                      </FieldLabel>
                      <TagsInput
                        id="oidc-mfa-amr-values"
                        placeholder="Type a value, press Enter"
                        value={value ?? []}
                        onValueChange={onChange}
                        validateTag={rejectDuplicateTag}
                        onValidationError={setAmrValueTagError}
                        isError={Boolean(amrValueTagError || error)}
                      />
                      <FieldDescription>
                        Counted as MFA in addition to the standard <Code>mfa</Code> value.
                      </FieldDescription>
                      <FieldError>{amrValueTagError ?? error?.message}</FieldError>
                    </Field>
                  )}
                />
              </FormSection>

              <FormSection
                title="Advanced"
                description="How Infisical reads group memberships from your IdP."
              >
                <Controller
                  control={control}
                  name="groupsClaimName"
                  render={({ field, fieldState: { error } }) => (
                    <Field>
                      <FieldLabel htmlFor="oidc-groups-claim-name">Groups claim</FieldLabel>
                      <Input
                        id="oidc-groups-claim-name"
                        className="font-mono"
                        placeholder="groups"
                        autoComplete="off"
                        isError={Boolean(error)}
                        {...field}
                      />
                      <FieldDescription>
                        The claim that lists a user&apos;s groups. Infisical reads it from the ID
                        token, or from the userinfo endpoint when the ID token doesn&apos;t include
                        it.
                      </FieldDescription>
                      <FieldError>{error?.message}</FieldError>
                    </Field>
                  )}
                />
                <Controller
                  control={control}
                  name="additionalScopes"
                  render={({ field: { value, onChange }, fieldState: { error } }) => (
                    <Field>
                      <FieldLabel htmlFor="oidc-additional-scopes">
                        Additional scopes (Optional)
                      </FieldLabel>
                      <TagsInput
                        id="oidc-additional-scopes"
                        placeholder="Type a scope, press Enter"
                        value={value ?? []}
                        onValueChange={onChange}
                        validateTag={validateScopeTag}
                        onValidationError={setScopeTagError}
                        isError={Boolean(scopeTagError || error)}
                      />
                      <FieldDescription>
                        Scopes to request besides openid, profile and email, for example a scope
                        your identity provider releases the groups claim under.
                      </FieldDescription>
                      <FieldError>{scopeTagError ?? error?.message}</FieldError>
                    </Field>
                  )}
                />
              </FormSection>
            </div>
            <SheetFooter className="justify-between border-t">
              <div className="flex gap-2">
                <Button type="submit" variant="org" isPending={isPending}>
                  {isExistingConfig ? "Update Configuration" : "Configure OIDC"}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    handlePopUpClose("addOIDC");
                    discardEdits();
                  }}
                >
                  Cancel
                </Button>
              </div>
              {!hideDelete && (
                <OrgPermissionCan I={OrgPermissionSsoActions.Delete} a={OrgPermissionSubjects.Sso}>
                  {(isAllowed) => (
                    <Button
                      type="button"
                      variant="danger"
                      isDisabled={!isAllowed}
                      onClick={() => setIsDeletePopupOpen.on()}
                    >
                      Delete
                    </Button>
                  )}
                </OrgPermissionCan>
              )}
            </SheetFooter>
          </form>
        </SheetContent>
      </Sheet>

      <AlertDialog
        open={isDeletePopupOpen}
        onOpenChange={() => setIsDeletePopupOpen.toggle()}
        isPending={deleteIsLoading}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogMedia>
              <Trash2 />
            </AlertDialogMedia>
            <AlertDialogTitle>Delete OIDC Configuration?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes the OIDC configuration and turns off SSO enforcement and SCIM for the
              organization. Members can&apos;t sign in through OIDC until it&apos;s configured
              again.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="danger"
              isPending={deleteIsLoading}
              onClick={(event) => {
                event.preventDefault();
                handleOidcDelete().catch(() => undefined);
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};
