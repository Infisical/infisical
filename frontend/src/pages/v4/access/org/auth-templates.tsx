import { useMemo, useRef, useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  DiscardChangesAlertDialog
} from "@infisical/cipher/ui/alert-dialog";
import { Button } from "@infisical/cipher/ui/button";
import {
  DataTable,
  type DataTableColumn,
  type DataTableRowActions
} from "@infisical/cipher/ui/data-table";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@infisical/cipher/ui/dialog";
import { DropdownMenuItem, DropdownMenuSeparator } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Field } from "@infisical/cipher/ui/field";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, InlineItem, Stack } from "@infisical/cipher/ui/layout";
import { MultiStep } from "@infisical/cipher/ui/multi-step";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { RowLink } from "@infisical/cipher/ui/row-link";
import { Select } from "@infisical/cipher/ui/select";
import { Switch } from "@infisical/cipher/ui/switch";
import { Textarea } from "@infisical/cipher/ui/textarea";

import { MachineIdentityTemplatesUpgradeIntent } from "@app/components/license/UpgradeGate/capability-upgrade-intents";
import { INFISICAL_SCHEDULE_DEMO_LINK } from "@app/const/links";
import {
  OrgGatewayPermissionActions,
  OrgPermissionMachineIdentityAuthTemplateActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import { IdentityKubernetesAuthTokenReviewMode } from "@app/hooks/api/identities/types";
import {
  type IdentityAuthTemplate,
  type MachineAuthTemplateUsage,
  MachineIdentityAuthMethod
} from "@app/hooks/api/identityAuthTemplates/types";

import { usePageSize } from "../../components/use-page-size";
import { useSearchPending } from "../../components/use-search-pending";
import { useV4Adapter } from "../../data/adapters";
import { useBillingSubscription } from "../../license/product-icon";
import { GatewayPicker } from "../../networking/gateway-picker";
import { accessLinks } from "../links";
import { useGo } from "../navigation";
import { useOrgId, useOrgPermission } from "../permissions";
import { usePlanGate } from "../plan-gate";
import { failed, readableFailure, saved } from "../toast";
import { RESTRICTED, type Sort } from "../ui";
import { Section } from "./detail-parts";
import { useDebounced } from "./use-debounced";

const METHODS = [
  { value: MachineIdentityAuthMethod.LDAP, label: "LDAP Auth" },
  { value: MachineIdentityAuthMethod.KUBERNETES, label: "Kubernetes Auth" },
  { value: MachineIdentityAuthMethod.OIDC, label: "OIDC Auth" }
];

const methodLabel = (method: MachineIdentityAuthMethod) =>
  METHODS.find((entry) => entry.value === method)?.label ?? method;

const endpointOf = (template: IdentityAuthTemplate) => {
  if (template.authMethod === MachineIdentityAuthMethod.KUBERNETES)
    return template.templateFields.kubernetesHost || "Gateway";
  if (template.authMethod === MachineIdentityAuthMethod.OIDC)
    return template.templateFields.oidcDiscoveryUrl;
  return template.templateFields.url;
};

type Draft = {
  name: string;
  method: MachineIdentityAuthMethod;
  url: string;
  bindDN: string;
  bindPass: string;
  searchBase: string;
  ldapCaCertificate: string;
  tokenReviewMode: IdentityKubernetesAuthTokenReviewMode;
  kubernetesHost: string;
  tokenReviewerJwt: string;
  clearTokenReviewerJwt: boolean;
  gatewayId: string | null;
  gatewayPoolId: string | null;
  caCert: string;
  verifyTlsCertificate: boolean;
  allowedAudience: string;
  oidcDiscoveryUrl: string;
  boundIssuer: string;
  boundAudiences: string;
};
type DraftErrors = Partial<Record<keyof Draft, string>>;

const REVIEW_MODES = [
  { value: IdentityKubernetesAuthTokenReviewMode.Gateway, label: "Gateway as reviewer" },
  { value: IdentityKubernetesAuthTokenReviewMode.Api, label: "Manual token reviewer JWT (API)" }
];

const CERT_PLACEHOLDER = "-----BEGIN CERTIFICATE----- ...";

const draftOf = (template?: IdentityAuthTemplate): Draft => {
  const draft: Draft = {
    name: template?.name ?? "",
    method: template?.authMethod ?? MachineIdentityAuthMethod.LDAP,
    url: "",
    bindDN: "",
    bindPass: "",
    searchBase: "",
    ldapCaCertificate: "",
    tokenReviewMode: IdentityKubernetesAuthTokenReviewMode.Api,
    kubernetesHost: "",
    tokenReviewerJwt: "",
    clearTokenReviewerJwt: false,
    gatewayId: null,
    gatewayPoolId: null,
    caCert: "",
    verifyTlsCertificate: true,
    allowedAudience: "",
    oidcDiscoveryUrl: "",
    boundIssuer: "",
    boundAudiences: ""
  };
  if (template?.authMethod === MachineIdentityAuthMethod.LDAP)
    return {
      ...draft,
      url: template.templateFields.url,
      bindDN: template.templateFields.bindDN,
      searchBase: template.templateFields.searchBase,
      ldapCaCertificate: template.templateFields.ldapCaCertificate ?? ""
    };
  if (template?.authMethod === MachineIdentityAuthMethod.KUBERNETES) {
    const fields = template.templateFields;
    return {
      ...draft,
      tokenReviewMode: fields.tokenReviewMode || IdentityKubernetesAuthTokenReviewMode.Api,
      kubernetesHost: fields.kubernetesHost ?? "",
      gatewayId: fields.gatewayId || null,
      gatewayPoolId: fields.gatewayPoolId || null,
      caCert: fields.caCert ?? "",
      verifyTlsCertificate: fields.verifyTlsCertificate ?? Boolean(fields.caCert),
      allowedAudience: fields.allowedAudience ?? ""
    };
  }
  if (template?.authMethod === MachineIdentityAuthMethod.OIDC)
    return {
      ...draft,
      oidcDiscoveryUrl: template.templateFields.oidcDiscoveryUrl,
      boundIssuer: template.templateFields.boundIssuer,
      boundAudiences: template.templateFields.boundAudiences ?? "",
      caCert: template.templateFields.caCert ?? ""
    };
  return draft;
};

const isUrl = (value: string) => {
  try {
    return Boolean(new URL(value));
  } catch {
    return false;
  }
};

const validate = (draft: Draft, isEdit: boolean): DraftErrors => {
  const errors: DraftErrors = {};
  if (!draft.name.trim()) errors.name = "Template name is required";
  if (draft.method === MachineIdentityAuthMethod.LDAP) {
    if (!draft.url.trim()) errors.url = "LDAP URL is required";
    if (!draft.bindDN.trim()) errors.bindDN = "Bind DN is required";
    if (!draft.bindPass && !isEdit) errors.bindPass = "Bind password is required";
    if (!draft.searchBase.trim()) errors.searchBase = "Search base / DN is required";
  }
  if (draft.method === MachineIdentityAuthMethod.KUBERNETES) {
    const isApi = draft.tokenReviewMode === IdentityKubernetesAuthTokenReviewMode.Api;
    const host = draft.kubernetesHost.trim();
    if (isApi && !host)
      errors.kubernetesHost =
        "When token review mode is set to API, a Kubernetes host must be provided";
    else if (isApi && !isUrl(host)) errors.kubernetesHost = "Kubernetes host must be a valid URL";
    if (!isApi && !draft.gatewayId && !draft.gatewayPoolId)
      errors.gatewayId =
        "When token review mode is set to Gateway, a gateway or gateway pool must be selected";
    if (isApi && draft.verifyTlsCertificate && !draft.caCert)
      errors.caCert =
        "A CA certificate is required when TLS certificate verification is enabled. Paste the Kubernetes API server's CA certificate or turn off verification.";
    if (isApi && !draft.verifyTlsCertificate && draft.caCert)
      errors.verifyTlsCertificate =
        "TLS certificate verification can't be turned off while a CA certificate is set. Remove the CA certificate or turn verification on.";
  }
  if (draft.method === MachineIdentityAuthMethod.OIDC) {
    const url = draft.oidcDiscoveryUrl.trim();
    if (!url) errors.oidcDiscoveryUrl = "OIDC discovery URL is required";
    else if (!isUrl(url)) errors.oidcDiscoveryUrl = "OIDC discovery URL must be a valid URL";
    else if (new URL(url).search || new URL(url).hash)
      errors.oidcDiscoveryUrl = "Please remove the query string or fragment.";
    else if (url.replace(/\/+$/, "").endsWith("/.well-known/openid-configuration"))
      errors.oidcDiscoveryUrl = "Please remove /.well-known/openid-configuration.";
    if (!draft.boundIssuer.trim()) errors.boundIssuer = "Issuer is required";
  }
  return errors;
};

const TemplateSheet = ({
  template,
  onClose
}: {
  template?: IdentityAuthTemplate;
  onClose: () => void;
}) => {
  const access = useV4Adapter("access");
  const orgId = useOrgId();
  const { permission } = useOrgPermission();
  const canAttachGateways = permission.can(
    OrgGatewayPermissionActions.AttachGateways,
    OrgPermissionSubjects.Gateway
  );
  const create = access.useCreateIdentityAuthTemplate();
  const update = access.useUpdateIdentityAuthTemplate();
  const [baseline] = useState(() => draftOf(template));
  const [draft, setDraft] = useState(baseline);
  const completed = useRef(false);
  const isEdit = Boolean(template);
  const isApi = draft.tokenReviewMode === IdentityKubernetesAuthTokenReviewMode.Api;
  const hasStoredTokenReviewerJwt =
    template?.authMethod === MachineIdentityAuthMethod.KUBERNETES &&
    Boolean(template.templateFields.hasTokenReviewerJwt);
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty: !completed.current && JSON.stringify(draft) !== JSON.stringify(baseline),
    onDiscard: onClose
  });
  const set = (patch: Partial<Draft>) => setDraft((current) => ({ ...current, ...patch }));
  const text = (
    key: keyof Draft,
    label: string,
    placeholder: string,
    { type = "text", optional = false } = {}
  ) => (
    <Field name={key} label={label} optional={optional}>
      <Input
        type={type}
        autoComplete={type === "password" ? "new-password" : "off"}
        placeholder={placeholder}
        value={draft[key] as string}
        onChange={(event) => set({ [key]: event.target.value })}
      />
    </Field>
  );
  const certificate = (
    key: "ldapCaCertificate" | "caCert",
    optional: boolean,
    description?: string
  ) => (
    <Field name={key} label="CA certificate" optional={optional} description={description}>
      <Textarea
        mono
        rows={4}
        maxRows={16}
        placeholder={CERT_PLACEHOLDER}
        value={draft[key]}
        onChange={(event) => {
          const { value } = event.target;
          set(
            key === "caCert" && value && !draft.verifyTlsCertificate
              ? { caCert: value, verifyTlsCertificate: true }
              : { [key]: value }
          );
        }}
      />
    </Field>
  );

  const templateFields = () => {
    if (draft.method === MachineIdentityAuthMethod.LDAP)
      return {
        url: draft.url.trim(),
        bindDN: draft.bindDN.trim(),
        searchBase: draft.searchBase.trim(),
        ldapCaCertificate: draft.ldapCaCertificate,
        ...(draft.bindPass || !isEdit ? { bindPass: draft.bindPass } : {})
      };
    if (draft.method === MachineIdentityAuthMethod.OIDC)
      return {
        oidcDiscoveryUrl: draft.oidcDiscoveryUrl.trim(),
        boundIssuer: draft.boundIssuer.trim(),
        boundAudiences: draft.boundAudiences.trim(),
        caCert: draft.caCert
      };
    const keepsJwt = isEdit && isApi && !draft.tokenReviewerJwt && !draft.clearTokenReviewerJwt;
    const gatewayUnchanged =
      isEdit &&
      draft.gatewayId === baseline.gatewayId &&
      draft.gatewayPoolId === baseline.gatewayPoolId;
    return {
      tokenReviewMode: draft.tokenReviewMode,
      kubernetesHost: isApi ? draft.kubernetesHost.trim() || null : null,
      caCert: isApi ? draft.caCert : "",
      verifyTlsCertificate: isApi ? Boolean(draft.caCert) || draft.verifyTlsCertificate : false,
      ...(keepsJwt ? {} : { tokenReviewerJwt: isApi ? draft.tokenReviewerJwt : "" }),
      ...(gatewayUnchanged
        ? {}
        : {
            gatewayId: draft.gatewayPoolId ? null : draft.gatewayId || null,
            gatewayPoolId: draft.gatewayPoolId || null
          }),
      allowedAudience: draft.allowedAudience.trim()
    };
  };

  const submit = async () => {
    if (template)
      await update
        .mutateAsync({
          templateId: template.id,
          organizationId: orgId,
          name: draft.name.trim(),
          templateFields: templateFields()
        })
        .catch(readableFailure("Couldn't update auth template"));
    else
      await create
        .mutateAsync({
          organizationId: orgId,
          name: draft.name.trim(),
          authMethod: draft.method,
          templateFields: templateFields() as Parameters<
            typeof create.mutateAsync
          >[0]["templateFields"]
        })
        .catch(readableFailure("Couldn't create auth template"));
    saved(`Successfully ${isEdit ? "updated" : "created"} auth template`);
    completed.current = true;
    onClose();
  };

  return (
    <>
      <MultiStep
        variant="sheet"
        size="md"
        open
        title={
          isEdit ? "Edit machine identity auth template" : "Create machine identity auth template"
        }
        description="One auth configuration that many machine identities can share."
        completeLabel={isEdit ? "Update template" : "Create template"}
        onOpenChange={(open) => {
          if (open) return;
          if (completed.current) onClose();
          else requestDiscard();
        }}
        onComplete={submit}
        steps={[
          {
            title: "Template",
            validate: () => {
              const errors = validate(draft, isEdit);
              return Object.values(errors).some(Boolean) ? { fields: errors } : true;
            },
            content: (
              <Stack gap={16}>
                {text("name", "Template name", "My Template")}
                <Field name="method" label="Authentication method">
                  <Select
                    label="Authentication method"
                    value={draft.method}
                    disabledReason={
                      isEdit ? "The method can't change after the template is created" : undefined
                    }
                    options={METHODS}
                    onChange={(value) => set({ method: value as MachineIdentityAuthMethod })}
                  />
                </Field>
                {draft.method === MachineIdentityAuthMethod.LDAP && (
                  <>
                    {text("url", "LDAP URL", "ldaps://domain-or-ip:636")}
                    {text("bindDN", "Bind DN", "cn=infisical,ou=Users,dc=example,dc=com")}
                    {text(
                      "bindPass",
                      "Bind password",
                      isEdit ? "Leave empty to keep the current password" : "********",
                      { type: "password" }
                    )}
                    {text("searchBase", "Search base / DN", "ou=machines,dc=acme,dc=com")}
                    {certificate(
                      "ldapCaCertificate",
                      true,
                      "PEM-encoded CA certificate the TLS client trusts when it connects to the LDAP server."
                    )}
                  </>
                )}
                {draft.method === MachineIdentityAuthMethod.KUBERNETES && (
                  <>
                    <Field name="gatewayId" label="Gateway" optional>
                      <GatewayPicker
                        label="Gateway"
                        value={{ gatewayId: draft.gatewayId, gatewayPoolId: draft.gatewayPoolId }}
                        disabledReason={canAttachGateways ? undefined : RESTRICTED}
                        onChange={(next) =>
                          set({
                            ...next,
                            ...(!next.gatewayId && !next.gatewayPoolId
                              ? { tokenReviewMode: IdentityKubernetesAuthTokenReviewMode.Api }
                              : {})
                          })
                        }
                      />
                    </Field>
                    <Field
                      name="tokenReviewMode"
                      label="Review mode"
                      help="How tokens are reviewed. Gateway as reviewer sends reviews through the selected gateway, which must run in Kubernetes with the system:auth-delegator ClusterRole binding."
                    >
                      <Select
                        label="Review mode"
                        value={draft.tokenReviewMode}
                        options={REVIEW_MODES}
                        onChange={(value) =>
                          set({ tokenReviewMode: value as IdentityKubernetesAuthTokenReviewMode })
                        }
                      />
                    </Field>
                    {isApi && (
                      <>
                        {text(
                          "kubernetesHost",
                          "Kubernetes host / base Kubernetes API URL",
                          "https://my-example-k8s-api-host.com"
                        )}
                        <Field name="tokenReviewerJwt" label="Token reviewer JWT" optional>
                          <Input
                            type="password"
                            autoComplete="new-password"
                            placeholder={
                              isEdit
                                ? "Leave empty to keep the current JWT"
                                : "eyJhbGciOiJSUzI1NiIs..."
                            }
                            value={draft.tokenReviewerJwt}
                            onChange={(event) => set({ tokenReviewerJwt: event.target.value })}
                          />
                        </Field>
                        {hasStoredTokenReviewerJwt && !draft.tokenReviewerJwt && (
                          <Field name="clearTokenReviewerJwt">
                            <Switch
                              layout="row"
                              label="Remove the stored token reviewer JWT on save"
                              description="Linked identities then review each client's token with that client's own JWT."
                              checked={draft.clearTokenReviewerJwt}
                              onChange={(clearTokenReviewerJwt) => set({ clearTokenReviewerJwt })}
                            />
                          </Field>
                        )}
                      </>
                    )}
                    {text("allowedAudience", "Allowed audience", "https://kubernetes.default.svc", {
                      optional: true
                    })}
                    {isApi && (
                      <>
                        <Field name="verifyTlsCertificate">
                          <Switch
                            layout="row"
                            label="Verify TLS certificate"
                            description="Checks the Kubernetes API server's TLS certificate against the CA certificate below."
                            checked={draft.caCert ? true : draft.verifyTlsCertificate}
                            disabledReason={
                              draft.caCert
                                ? "Verification stays on while a CA certificate is set. Clear the CA certificate to turn it off."
                                : undefined
                            }
                            onChange={(verifyTlsCertificate) => set({ verifyTlsCertificate })}
                          />
                        </Field>
                        {certificate("caCert", !draft.verifyTlsCertificate && !draft.caCert)}
                      </>
                    )}
                  </>
                )}
                {draft.method === MachineIdentityAuthMethod.OIDC && (
                  <>
                    {text(
                      "oidcDiscoveryUrl",
                      "OIDC discovery URL",
                      "https://token.actions.githubusercontent.com"
                    )}
                    {text("boundIssuer", "Issuer", "https://token.actions.githubusercontent.com")}
                    <Field
                      name="boundAudiences"
                      label="Audiences"
                      optional
                      description="Comma-separated values the token's aud claim must match."
                    >
                      <Input
                        autoComplete="off"
                        placeholder="service1, service2"
                        value={draft.boundAudiences}
                        onChange={(event) => set({ boundAudiences: event.target.value })}
                      />
                    </Field>
                    {certificate(
                      "caCert",
                      true,
                      "PEM-encoded CA certificate trusted when connecting to the identity provider's endpoints."
                    )}
                  </>
                )}
              </Stack>
            )
          }
        ]}
      />
      <DiscardChangesAlertDialog
        {...discardDialogProps}
        title="Discard changes to this auth template?"
      />
    </>
  );
};

const UsagesDialog = ({
  template,
  onClose
}: {
  template: IdentityAuthTemplate;
  onClose: () => void;
}) => {
  const go = useGo();
  const orgId = useOrgId();
  const { data: usages = [], isPending } = useV4Adapter("access").useIdentityAuthTemplateUsages({
    templateId: template.id,
    organizationId: orgId
  });
  const columns: DataTableColumn<MachineAuthTemplateUsage>[] = [
    {
      id: "name",
      header: "Identity name",
      grow: true,
      render: (usage) => (
        <RowLink link={go.link(accessLinks.orgIdentity(orgId, usage.identityId))}>
          {usage.identityName}
        </RowLink>
      )
    },
    { id: "id", header: "Identity ID", render: (usage) => <code>{usage.identityId}</code> }
  ];
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{`Usages for identity auth template: ${template.name}`}</DialogTitle>
        </DialogHeader>
        <DataTable
          ghost={false}
          label={`Machine identities using ${template.name}`}
          rows={usages}
          columns={columns}
          getRowId={(usage) => usage.identityId}
          rowLabel={(usage) => usage.identityName}
          loading={isPending}
          loadingRows={3}
          empty={
            <EmptyState
              size="sm"
              icon="machine"
              title="This template is not currently being used by any identities"
            />
          }
        />
      </DialogContent>
    </Dialog>
  );
};

export const AuthTemplatesSection = () => {
  const access = useV4Adapter("access");
  const orgId = useOrgId();
  const { permission } = useOrgPermission();
  const can = (action: OrgPermissionMachineIdentityAuthTemplateActions) =>
    permission.can(action, OrgPermissionSubjects.MachineIdentityAuthTemplate);
  const canList = can(OrgPermissionMachineIdentityAuthTemplateActions.ListTemplates);
  const canCreate = can(OrgPermissionMachineIdentityAuthTemplateActions.CreateTemplates);
  const canEdit = can(OrgPermissionMachineIdentityAuthTemplateActions.EditTemplates);
  const canDelete = can(OrgPermissionMachineIdentityAuthTemplateActions.DeleteTemplates);
  const subscription = useBillingSubscription();
  const licensed = !subscription || subscription.machineIdentityAuthTemplates;
  const templatesGate = usePlanGate(
    "machineIdentityAuthTemplates",
    MachineIdentityTemplatesUpgradeIntent,
    "organization.identity"
  );
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = usePageSize("templatesTable", 20);
  const [sort, setSort] = useState<Sort>({ columnId: "name", direction: "asc" });
  const debouncedSearch = useDebounced(search.trim());
  const { data, isPending, isPlaceholderData } = access.useIdentityAuthTemplates({
    organizationId: orgId,
    limit: perPage,
    offset: (page - 1) * perPage,
    search: debouncedSearch,
    isDisabled: !canList || !licensed
  });
  const searchPending = useSearchPending(debouncedSearch, isPlaceholderData);
  const remove = access.useDeleteIdentityAuthTemplate();
  const [editing, setEditing] = useState<{ template?: IdentityAuthTemplate }>();
  const [usages, setUsages] = useState<IdentityAuthTemplate>();
  const [deleting, setDeleting] = useState<IdentityAuthTemplate>();
  const totalCount = data?.totalCount ?? 0;
  const searching = Boolean(debouncedSearch);
  const loading = canList && licensed && isPending;
  const rows = useMemo(
    () =>
      [...(data?.templates ?? [])].sort(
        (a, b) =>
          (sort.columnId === "method"
            ? methodLabel(a.authMethod).localeCompare(methodLabel(b.authMethod))
            : a.name.localeCompare(b.name)) * (sort.direction === "asc" ? 1 : -1)
      ),
    [data, sort]
  );

  const columns: DataTableColumn<IdentityAuthTemplate>[] = [
    {
      id: "name",
      header: "Name",
      sortable: true,
      primary: true,
      grow: true,
      minWidth: 160,
      render: (template) => <span>{template.name}</span>
    },
    {
      id: "method",
      header: "Method",
      sortable: true,
      render: (template) => (
        <Inline gap={8} wrap={false}>
          <Icon
            name={template.authMethod === MachineIdentityAuthMethod.KUBERNETES ? "apps" : "key"}
          />
          <InlineItem truncate>{methodLabel(template.authMethod)}</InlineItem>
        </Inline>
      )
    },
    {
      id: "endpoint",
      header: "Host / URL",
      render: (template) => <span>{endpointOf(template)}</span>
    }
  ];

  const rowActions: DataTableRowActions<IdentityAuthTemplate> = {
    inline: [
      {
        label: "Edit template",
        icon: "settings",
        disabledReason: () => (canEdit ? undefined : RESTRICTED),
        onSelect: (template) => setEditing({ template })
      }
    ],
    renderMenu: (template) => (
      <>
        <DropdownMenuItem onSelect={() => setUsages(template)}>
          <Icon name="eye" />
          View usages
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          disabledReason={canDelete ? undefined : RESTRICTED}
          onSelect={() => setDeleting(template)}
        >
          <Icon name="trash" />
          Delete template
        </DropdownMenuItem>
      </>
    )
  };

  return (
    <Section
      title="Machine identity auth templates"
      action={
        <Button
          variant="outline"
          icon="plus"
          disabledReason={canCreate ? undefined : RESTRICTED}
          onClick={() => !templatesGate.blocked() && setEditing({})}
        >
          Create
        </Button>
      }
    >
      {canList && !licensed && (
        <EmptyState
          size="sm"
          icon="lock"
          title="This feature has not been activated for your license."
          description="Contact us to learn more."
          actions={
            <Button variant="outline" asChild>
              <a href={INFISICAL_SCHEDULE_DEMO_LINK} target="_blank" rel="noopener noreferrer">
                Talk to us
              </a>
            </Button>
          }
        />
      )}
      {templatesGate.upgradeGate}
      {canList && licensed && (loading || searching || totalCount > 0) && (
        <>
          <Input
            icon="search"
            placeholder="Search templates by name..."
            aria-label="Search templates by name"
            value={search}
            pending={searchPending.search}
            onClear={() => {
              setSearch("");
              setPage(1);
            }}
            clearLabel="Clear search"
            onChange={(event) => {
              setSearch(event.target.value);
              setPage(1);
            }}
          />
          <DataTable
            label="Machine identity auth templates"
            rows={rows}
            columns={columns}
            rowActions={rowActions}
            getRowId={(template) => template.id}
            rowLabel={(template) => template.name}
            loading={loading}
            refreshing={searchPending.results}
            loadingRows={3}
            sort={sort}
            onSortChange={setSort}
            empty={
              <NoResultsState
                onClear={() => {
                  setSearch("");
                  setPage(1);
                }}
              />
            }
            pagination={
              !loading && totalCount > 0 ? (
                <Pagination
                  label="Auth template pages"
                  variant="compact"
                  page={page}
                  total={totalCount}
                  pageSize={perPage}
                  pageSizeOptions={[10, 20, 50, 100]}
                  onPageChange={setPage}
                  onPageSizeChange={(size) => {
                    setPerPage(size);
                    setPage(1);
                  }}
                />
              ) : undefined
            }
          />
        </>
      )}
      {editing && (
        <TemplateSheet
          key={editing.template?.id ?? "new"}
          template={editing.template}
          onClose={() => setEditing(undefined)}
        />
      )}
      {usages && <UsagesDialog template={usages} onClose={() => setUsages(undefined)} />}
      <AlertDialog
        open={Boolean(deleting)}
        onOpenChange={(open) => !open && setDeleting(undefined)}
      >
        <AlertDialogContent tone="danger" confirmText="delete">
          <AlertDialogHeader>
            <AlertDialogTitle>{`Delete ${deleting?.name ?? "template"}?`}</AlertDialogTitle>
            <AlertDialogDescription>This action cannot be undone.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={async () => {
                if (!deleting) return;
                setDeleting(undefined);
                try {
                  await remove.mutateAsync({ templateId: deleting.id, organizationId: orgId });
                  saved("Successfully deleted template");
                } catch (error) {
                  failed("Failed to delete template", error);
                }
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Section>
  );
};
