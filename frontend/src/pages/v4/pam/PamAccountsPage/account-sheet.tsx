import { type HTMLAttributes, useId, useMemo, useState } from "react";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Badge } from "@infisical/cipher/ui/badge";
import { Combobox } from "@infisical/cipher/ui/combobox";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Field, FieldSet } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { type DataListItem, DataList } from "@infisical/cipher/ui/list";
import { MiddleTruncate } from "@infisical/cipher/ui/middle-truncate";
import {
  Sheet,
  SheetAside,
  SheetBody,
  SheetContent,
  SheetFooter,
  SheetHeader
} from "@infisical/cipher/ui/sheet";
import { Skeleton } from "@infisical/cipher/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@infisical/cipher/ui/tabs";
import { Textarea } from "@infisical/cipher/ui/textarea";
import { Link } from "@tanstack/react-router";
import { format } from "date-fns";

import {
  accountTypeRequiresRecording,
  PamAccountAccessibilityIssue,
  PamFieldWidget,
  PamResourcePermissionActions,
  type TPamAccount,
  type TPamAccountTypeMetadata,
  type TPamFieldDescriptor
} from "@app/hooks/api/pam";
import { PamSheetTab, usePamSheetState } from "@app/hooks/usePamSheetState";
import { ProviderIcon } from "@app/pages/v4/components/provider-icon";

import { useOrgId } from "../../access/permissions";
import { errorMessage, failed, saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import type { PamAdapter } from "../../data/pam/contract";
import { orgHref, useGo } from "../../links";
import { SaveFooterSlot, SheetSaveFooter, useSheetDiscardGuard } from "../sheet-save";
import {
  applyForcedRules,
  buildEditCredentialValues,
  buildEditFieldValues,
  filterUnchangedCredentials,
  knownFieldsFor,
  missingFieldErrors,
  omitUnsetAbsentFields,
  REQUIRED,
  serverFieldErrors,
  type TFieldErrors,
  type TFieldGroup,
  type TFieldValues
} from "./account-form";
import { CredentialHealth, OverridesPanel, RotationPanel } from "./account-settings";
import { MembersPanel } from "./members";
import { SchemaFields } from "./schema-fields";
import { visibleAccountTabs } from "./sheet-tabs";
import { SshCaNotice } from "./ssh-ca-notice";

const ISSUE_TAB: Record<PamAccountAccessibilityIssue, PamSheetTab> = {
  [PamAccountAccessibilityIssue.NoCredential]: PamSheetTab.Configuration,
  [PamAccountAccessibilityIssue.NoGateway]: PamSheetTab.Advanced,
  [PamAccountAccessibilityIssue.NoRecordingConfig]: PamSheetTab.Advanced,
  [PamAccountAccessibilityIssue.NoApprovalConfig]: PamSheetTab.Configuration
};

const tabsWithIssues = (account: TPamAccount) =>
  new Set(account.accessibilityIssues.map((issue) => ISSUE_TAB[issue]));

type Draft = {
  name: string;
  description: string;
  folderId: string;
  templateId: string;
  values: TFieldValues;
};

const draftOf = (account: TPamAccount, metadata: TPamAccountTypeMetadata): Draft => ({
  name: account.name,
  description: account.description ?? "",
  folderId: account.folderId,
  templateId: account.templateId,
  values: {
    connectionDetails: buildEditFieldValues(metadata.connectionFields, account.connectionDetails),
    credentials: buildEditCredentialValues(metadata.credentialFields, account.credentials)
  }
});

const sameDraft = (a: Draft, b: Draft) => JSON.stringify(a) === JSON.stringify(b);

const fieldValue = (field: TPamFieldDescriptor, value: unknown) => {
  if (typeof value === "boolean") return value ? "Enabled" : "Disabled";
  if (field.widget === PamFieldWidget.Textarea) return <Badge tone="ok">Configured</Badge>;
  return <MiddleTruncate text={String(value)} mono />;
};

const AccountSummary = ({
  account,
  metadata
}: {
  account: TPamAccount;
  metadata?: TPamAccountTypeMetadata;
}) => {
  const orgId = useOrgId();
  const go = useGo();
  const items: DataListItem[] = [
    ...(account.description ? [["Description", account.description] as DataListItem] : []),
    [
      "Template",
      <Link
        key="template"
        {...go.link(orgHref(orgId, `/pam/templates?templateId=${account.templateId}`))}
      >
        {account.templateName}
      </Link>
    ],
    ...(metadata?.connectionFields ?? [])
      .filter(
        (field) =>
          !field.secret &&
          account.connectionDetails[field.key] !== undefined &&
          account.connectionDetails[field.key] !== null &&
          account.connectionDetails[field.key] !== ""
      )
      .map((field): DataListItem => [
        field.label,
        fieldValue(field, account.connectionDetails[field.key])
      ]),
    ...(account.credentials.username
      ? [
          [
            "Username",
            <MiddleTruncate key="username" text={String(account.credentials.username)} mono />
          ] as DataListItem
        ]
      : []),
    ["Created", format(new Date(account.createdAt), "MMMM do, yyyy")]
  ];
  return <DataList variant="props" items={items} />;
};

const AccountForm = ({
  account,
  metadata,
  panel,
  update,
  canCheckHealth,
  onDirtyChange
}: {
  account: TPamAccount;
  metadata: TPamAccountTypeMetadata;
  panel: HTMLAttributes<HTMLDivElement>;
  canCheckHealth: boolean;
  update: ReturnType<PamAdapter["useUpdateAccount"]>;
  onDirtyChange: (dirty: boolean) => void;
}) => {
  const pam = useV4Adapter("pam");
  const { data: folders = [] } = pam.useFolders();
  const { data: templates = [] } = pam.useTemplates({ type: account.accountType });
  const initial = useMemo(() => draftOf(account, metadata), [account, metadata]);
  const [draft, setDraft] = useState(initial);
  const [errors, setErrors] = useState<TFieldErrors>({});
  const pending = update.isPending;
  const dirty = !sameDraft(draft, initial);

  const setDirtyDraft = (next: Draft) => {
    setDraft(next);
    onDirtyChange(!sameDraft(next, initial));
  };

  const templateOptions = templates.map(({ id, name }) => ({ value: id, label: name }));
  if (!templateOptions.some(({ value }) => value === account.templateId))
    templateOptions.unshift({ value: account.templateId, label: account.templateName });

  const changeField = (group: TFieldGroup) => (key: string, value: unknown) => {
    setDirtyDraft({
      ...draft,
      values: applyForcedRules(metadata, {
        ...draft.values,
        [group]: { ...draft.values[group], [key]: value }
      })
    });
    setErrors((current) => ({ ...current, [`${group}.${key}`]: "" }));
  };

  const submit = async () => {
    const nextErrors = missingFieldErrors(metadata, draft.values);
    if (!draft.name.trim()) nextErrors.name = REQUIRED;
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length) return false;
    const credentials = filterUnchangedCredentials(draft.values.credentials);
    try {
      await update.mutateAsync({
        accountId: account.id,
        accountType: account.accountType,
        name: draft.name.trim(),
        description: draft.description.trim() || null,
        folderId: draft.folderId,
        templateId: draft.templateId,
        connectionDetails: omitUnsetAbsentFields(
          draft.values.connectionDetails,
          account.connectionDetails
        ),
        ...(credentials ? { credentials } : {})
      });
      saved("Account updated");
      onDirtyChange(false);
      return true;
    } catch (error) {
      const { fields, unmapped } = serverFieldErrors(error, knownFieldsFor(metadata));
      setErrors(fields);
      if (unmapped.length || !Object.keys(fields).length)
        failed(
          "Failed to update account",
          unmapped.length ? new Error(unmapped.join(", ")) : error
        );
      return false;
    }
  };

  return (
    <>
      <SheetBody {...panel}>
        <form
          id="pam-account-configure"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <Stack gap={24}>
            <FieldSet legend="General">
              <Stack gap={16}>
                <Field label="Name" error={errors.name}>
                  <Input
                    autoComplete="off"
                    value={draft.name}
                    invalid={Boolean(errors.name)}
                    onChange={(event) => {
                      setDirtyDraft({ ...draft, name: event.target.value });
                      setErrors((current) => ({ ...current, name: "" }));
                    }}
                  />
                </Field>
                <Field label="Description" optional>
                  <Textarea
                    rows={2}
                    value={draft.description}
                    onChange={(event) =>
                      setDirtyDraft({ ...draft, description: event.target.value })
                    }
                  />
                </Field>
                <Field label="Folder" error={errors.folderId}>
                  <Combobox
                    label="Folder"
                    value={draft.folderId}
                    options={folders.map(({ id, name }) => ({ value: id, label: name }))}
                    onChange={(folderId) => setDirtyDraft({ ...draft, folderId })}
                  />
                </Field>
                <Field label="Template" error={errors.templateId}>
                  <Combobox
                    label="Template"
                    value={draft.templateId}
                    options={templateOptions}
                    onChange={(templateId) => setDirtyDraft({ ...draft, templateId })}
                  />
                </Field>
              </Stack>
            </FieldSet>
            <FieldSet legend="Connection details">
              <SchemaFields
                group="connectionDetails"
                metadata={metadata}
                values={draft.values}
                errors={errors}
                onChange={changeField("connectionDetails")}
                onPasteValues={(values) =>
                  setDirtyDraft({ ...draft, values: applyForcedRules(metadata, values) })
                }
              />
            </FieldSet>
            {metadata.credentialFields.length > 0 && (
              <FieldSet legend="Credentials">
                <Stack gap={16}>
                  <SchemaFields
                    group="credentials"
                    metadata={metadata}
                    values={draft.values}
                    errors={errors}
                    keepsSecrets
                    onChange={changeField("credentials")}
                  />
                  <CredentialHealth
                    accountId={account.id}
                    canCheck={canCheckHealth}
                    onBeforeCheck={async () => !dirty || submit()}
                  />
                </Stack>
              </FieldSet>
            )}
          </Stack>
        </form>
      </SheetBody>
      <SheetSaveFooter
        dirty={dirty}
        pending={pending}
        form="pam-account-configure"
        onDiscard={() => {
          setDraft(initial);
          setErrors({});
          onDirtyChange(false);
        }}
      />
    </>
  );
};

const AccountTabBody = ({
  account,
  metadata,
  error,
  activeTab,
  panel,
  update,
  canCheckHealth,
  onDirtyChange
}: {
  account?: TPamAccount;
  metadata?: TPamAccountTypeMetadata;
  error: unknown;
  activeTab?: string;
  panel: HTMLAttributes<HTMLDivElement>;
  update: ReturnType<PamAdapter["useUpdateAccount"]>;
  canCheckHealth: boolean;
  onDirtyChange: (dirty: boolean) => void;
}) => {
  if (!account || !metadata)
    return (
      <SheetBody>
        {!account && error ? (
          <EmptyState
            size="sm"
            icon="alert"
            title="Could not load this account"
            description={errorMessage(error) || "Please try again."}
          />
        ) : (
          <Stack gap={12}>
            <Skeleton height={24} />
            <Skeleton height={120} />
          </Stack>
        )}
      </SheetBody>
    );
  if (activeTab === PamSheetTab.Configuration)
    return (
      <AccountForm
        key={`${account.id}-${account.updatedAt}`}
        account={account}
        metadata={metadata}
        panel={panel}
        update={update}
        canCheckHealth={canCheckHealth}
        onDirtyChange={onDirtyChange}
      />
    );
  if (activeTab === PamSheetTab.Permissions)
    return (
      <SheetBody {...panel}>
        <MembersPanel
          scope="account"
          resourceId={account.id}
          inheritFrom={{ folderId: account.folderId, folderName: account.folderName }}
        />
      </SheetBody>
    );
  if (activeTab === PamSheetTab.Rotation)
    return (
      <RotationPanel
        key={account.id}
        accountId={account.id}
        metadata={metadata}
        panel={panel}
        onDirtyChange={onDirtyChange}
      />
    );
  if (activeTab === PamSheetTab.Advanced)
    return (
      <OverridesPanel
        key={`${account.id}-${account.updatedAt}`}
        account={account}
        metadata={metadata}
        panel={panel}
        onDirtyChange={onDirtyChange}
      />
    );
  return <SheetBody {...(activeTab ? panel : {})} />;
};

const tabHasSaveFooter = (
  tab: PamSheetTab | undefined,
  account: TPamAccount | undefined,
  metadata: TPamAccountTypeMetadata | undefined,
  canManageRotation: boolean
) => {
  if (!account || !metadata) return false;
  if (tab === PamSheetTab.Configuration) return true;
  if (tab === PamSheetTab.Rotation) return canManageRotation;
  if (tab !== PamSheetTab.Advanced) return false;
  return metadata.requiresGateway !== false || accountTypeRequiresRecording(account.accountType);
};

export const AccountSheet = ({
  accountId,
  onOpenChange
}: {
  accountId?: string;
  onOpenChange: (open: boolean) => void;
}) => {
  const pam = useV4Adapter("pam");
  const { tab, setTab } = usePamSheetState("accountId");
  const { data: account, isPending, error } = pam.useAccount(accountId);
  const { data: accountTypes = [] } = pam.useAccountTypes();
  const { can } = pam.useAccountActions(accountId ?? "", Boolean(accountId));
  const update = pam.useUpdateAccount();
  const [dirty, setDirty] = useState(false);
  const [footer, setFooter] = useState<HTMLElement | null>(null);
  const metadata = accountTypes.find(({ type }) => type === account?.accountType);

  const close = () => {
    setDirty(false);
    onOpenChange(false);
  };
  const guard = useSheetDiscardGuard({
    dirty,
    onClose: close,
    onTabChange: (next) => {
      setDirty(false);
      setTab(next);
    }
  });

  const tabs = account
    ? visibleAccountTabs(can, account.accountType).map((definition) => ({
        value: definition.value,
        label: tabsWithIssues(account).has(definition.value) ? (
          <Inline gap={8} align="center" wrap={false}>
            {definition.label}
            <Badge tone="warn" dot size="sm">
              Needs setup
            </Badge>
          </Inline>
        ) : (
          definition.label
        )
      }))
    : [];
  const activeTab = tabs.find(({ value }) => value === tab)?.value ?? tabs[0]?.value;
  const tabsId = useId();
  const panel = {
    role: "tabpanel",
    id: `${tabsId}-panel`,
    "aria-labelledby": `${tabsId}-${activeTab}`
  };
  const hasSaveFooter = tabHasSaveFooter(
    activeTab,
    isPending ? undefined : account,
    metadata,
    can(PamResourcePermissionActions.ManageRotation)
  );

  return (
    <>
      <Sheet
        open={Boolean(accountId)}
        onOpenChange={(next) => {
          if (!next) guard.requestClose();
        }}
      >
        <SheetContent size="xl" pending={update.isPending}>
          <SheetAside
            mainLabel="Account"
            media={metadata && <ProviderIcon icon={metadata.icon} alt={metadata.name} size="md" />}
            title={account?.name ?? "Account"}
            description={account?.folderName}
            badges={
              metadata && (
                <>
                  <Badge tone="outline">{metadata.name}</Badge>
                  {account?.isStale && <Badge tone="soft">Stale</Badge>}
                </>
              )
            }
          >
            {account ? (
              <Stack gap={16}>
                <AccountSummary account={account} metadata={metadata} />
                {can(PamResourcePermissionActions.EditAccounts) && (
                  <SshCaNotice
                    accountType={account.accountType}
                    authMethod={account.credentials.authMethod as string | undefined}
                    accountId={account.id}
                  />
                )}
              </Stack>
            ) : (
              <Skeleton lines={6} />
            )}
          </SheetAside>
          <SheetHeader
            tabs={
              activeTab && (
                <Tabs value={activeTab} onChange={guard.requestTab}>
                  <TabsList aria-label="Account sections">
                    {tabs.map(({ value, label }) => (
                      <TabsTrigger
                        key={value}
                        value={value}
                        id={`${tabsId}-${value}`}
                        aria-controls={panel.id}
                      >
                        {label}
                      </TabsTrigger>
                    ))}
                  </TabsList>
                </Tabs>
              )
            }
          />
          <SaveFooterSlot value={footer}>
            <AccountTabBody
              account={isPending ? undefined : account}
              metadata={metadata}
              error={error}
              activeTab={activeTab}
              panel={panel}
              update={update}
              canCheckHealth={can(PamResourcePermissionActions.ViewCredentials)}
              onDirtyChange={setDirty}
            />
          </SaveFooterSlot>
          {hasSaveFooter && <SheetFooter ref={setFooter} />}
        </SheetContent>
      </Sheet>
      <DiscardChangesAlertDialog
        {...guard.discardDialogProps}
        description="Your unsaved account changes will be lost."
      />
    </>
  );
};
