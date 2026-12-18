import { type ReactNode, useEffect, useReducer, useRef, useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { Alert } from "@infisical/cipher/ui/alert";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { DataList, type DataListItem } from "@infisical/cipher/ui/list";
import { MiddleTruncate } from "@infisical/cipher/ui/middle-truncate";
import { MultiStep } from "@infisical/cipher/ui/multi-step";
import { Select } from "@infisical/cipher/ui/select";
import {
  Sheet,
  SheetAside,
  SheetBody,
  SheetContent,
  SheetFooter
} from "@infisical/cipher/ui/sheet";
import { Skeleton } from "@infisical/cipher/ui/skeleton";
import { Switch } from "@infisical/cipher/ui/switch";
import { Meta, StatusText, Text } from "@infisical/cipher/ui/text";
import { Textarea } from "@infisical/cipher/ui/textarea";

import {
  formatAccessDurationLimit,
  getAccessDurationOptions
} from "@app/helpers/pamAccessDuration";
import type {
  TAutoApprovalInputDetails,
  TAutoApprovalInputValue
} from "@app/hooks/api/approvalPolicies";
import {
  PamAccessStatus,
  PamAccessType,
  PamApproverType,
  PamFieldWidget,
  type TPamAccessRequest,
  type TPamAccountListItem,
  type TPamAccountTypeMetadata,
  type TPamApprovalWorkflowStep,
  type TPamFieldDescriptor
} from "@app/hooks/api/pam";
import { ProviderIcon } from "@app/pages/v4/components/provider-icon";
import { ProviderLogo } from "@app/pages/v4/components/provider-logo";

import { failed, readableFailure, saved, toast } from "../../access/toast";
import { copyText } from "../../clipboard";
import { useV4Adapter } from "../../data/adapters";
import type { PamAccessAdapter } from "../../data/pam-access/contract";
import { DeviceVerification, isDeviceVerificationRequired } from "../device-verification";

const durationChoices = (maxSeconds: number | null) => {
  const options = getAccessDurationOptions(maxSeconds);
  const fallback = options.some(({ value }) => value === "1h")
    ? "1h"
    : options[options.length - 1].value;
  return { options, fallback };
};

const BREAK_GLASS_MIN = 10;
const GRANTED_BY_BREAK_GLASS = "Access granted. The approvers you skipped have been notified.";

const inputKey = (input: { connectionId: string; subject: string }) =>
  `${input.connectionId}:${input.subject}`;

const toInputValues = (
  inputs: TAutoApprovalInputDetails[],
  values: Record<string, string>
): TAutoApprovalInputValue[] =>
  inputs
    .map((input) => ({
      connectionId: input.connectionId,
      subject: input.subject,
      value: values[inputKey(input)]?.trim() ?? ""
    }))
    .filter(({ value }) => value);

const detailValue = (field: TPamFieldDescriptor, value: unknown) => {
  if (typeof value === "boolean") return value ? "Enabled" : "Disabled";
  if (field.widget === PamFieldWidget.Textarea) return <Badge tone="ok">Configured</Badge>;
  return <MiddleTruncate text={String(value)} mono />;
};

type AccountIdentity = Pick<TPamAccountListItem, "id" | "name" | "description" | "accountType">;

const useAccountDetails = (account: AccountIdentity | null, meta?: TPamAccountTypeMetadata) => {
  const { data: full } = useV4Adapter("pam").useAccount(account?.id);
  if (!account) return [];
  const rows = (fields: TPamFieldDescriptor[] = [], source: Record<string, unknown> = {}) =>
    fields
      .filter(
        (field) =>
          !field.secret &&
          source[field.key] !== undefined &&
          source[field.key] !== null &&
          source[field.key] !== ""
      )
      .map((field): DataListItem => [field.label, detailValue(field, source[field.key])]);
  return [
    ...rows(meta?.connectionFields, full?.connectionDetails),
    ...rows(meta?.credentialFields, full?.credentials)
  ];
};

const AccessTypeBadge = ({ accessType }: { accessType: PamAccessType }) =>
  accessType === PamAccessType.Credential ? (
    <Badge tone="warn" icon="key">
      Credentials
    </Badge>
  ) : (
    <Badge tone="outline" icon="rocket">
      Session
    </Badge>
  );

export const AccessSheetTitle = ({
  account,
  meta,
  accessType
}: {
  account: AccountIdentity | null;
  meta?: TPamAccountTypeMetadata;
  accessType?: PamAccessType;
}) => (
  <Inline gap={8} align="center">
    <Inline gap={8} align="center" wrap={false}>
      {meta && <ProviderIcon icon={meta.icon} alt={meta.name} size="sm" />}
      <span style={{ overflowWrap: "anywhere" }}>{account?.name ?? "Account"}</span>
    </Inline>
    {meta && <Badge tone="outline">{meta.name}</Badge>}
    {accessType && <AccessTypeBadge accessType={accessType} />}
  </Inline>
);

export const AccountOverview = ({
  account,
  meta
}: {
  account: AccountIdentity | null;
  meta?: TPamAccountTypeMetadata;
}) => {
  const details = useAccountDetails(account, meta);
  if (!account?.description && !details.length) return null;
  return (
    <Stack gap={12}>
      {account?.description && <Text muted>{account.description}</Text>}
      {details.length > 0 && <DataList variant="props" items={details} />}
    </Stack>
  );
};

const ApprovalWorkflow = ({
  steps,
  waiting
}: {
  steps: TPamApprovalWorkflowStep[];
  waiting: boolean;
}) => {
  if (!steps.length) return null;
  return (
    <Stack gap={8}>
      <Text>{`Approval workflow, ${steps.length} ${steps.length > 1 ? "steps" : "step"}`}</Text>
      {steps.map((step, index) => (
        <Card
          key={step.approvers.map(({ type, name }) => `${type}:${name}`).join(",")}
          size="sm"
          title={`Step ${index + 1}`}
          badges={
            waiting ? (
              <StatusText tone="warn" icon="clock">
                Awaiting
              </StatusText>
            ) : undefined
          }
        >
          <Stack gap={8}>
            <Meta mono={false}>
              {step.requiredApprovals <= 1
                ? "Any one approves"
                : `${step.requiredApprovals} approvals required`}
            </Meta>
            <Inline gap={8}>
              {step.approvers.map((approver) => (
                <Badge
                  key={`${approver.type}-${approver.name}`}
                  tone="outline"
                  icon={approver.type === PamApproverType.Group ? "users" : "user"}
                >
                  {approver.type === PamApproverType.Group && approver.memberCount !== undefined
                    ? `${approver.name}, ${approver.memberCount}`
                    : approver.name}
                </Badge>
              ))}
            </Inline>
          </Stack>
        </Card>
      ))}
    </Stack>
  );
};

type RequestTarget = {
  account: TPamAccountListItem;
  accessType: PamAccessType;
};

const announceSubmission = (
  request: TPamAccessRequest | undefined,
  isCredential: boolean,
  isBreakGlass: boolean
) => {
  if (isBreakGlass) {
    saved(GRANTED_BY_BREAK_GLASS);
    return;
  }
  const outcome = request?.autoApproval;
  if (request?.autoApprovedAt) {
    const rule = outcome?.rules.find(({ id }) => id === outcome.approvedByRuleId);
    saved(`Access approved by the auto-approval rule "${rule?.name ?? "auto-approval"}"`);
    return;
  }
  const closest = outcome?.rules
    .map((rule) => ({
      rule,
      failedCount: rule.conditions.filter(({ passed }) => !passed).length,
      passedCount: rule.conditions.filter(({ passed }) => passed).length
    }))
    .sort((a, b) => a.failedCount - b.failedCount || b.passedCount - a.passedCount)[0]?.rule;
  const firstFailure = closest?.conditions.find(({ passed, reason }) => !passed && reason)?.reason;
  const submitted = isCredential
    ? "Credential access request submitted"
    : "Access request submitted";
  if (outcome && closest)
    toast({
      title: submitted,
      description: firstFailure
        ? `It wasn't auto-approved: ${firstFailure}`
        : "It wasn't auto-approved"
    });
  else saved(submitted);
};

const PendingRequest = ({
  isCredential,
  steps,
  canBreakGlass,
  bypassReason,
  onBypassReasonChange,
  pending,
  onBreakGlass
}: {
  isCredential: boolean;
  steps: TPamApprovalWorkflowStep[];
  canBreakGlass: boolean;
  bypassReason: string;
  onBypassReasonChange: (value: string) => void;
  pending: boolean;
  onBreakGlass: () => void;
}) => (
  <Stack gap={24}>
    <Alert
      tone="warn"
      title={
        isCredential
          ? "Your credential request is awaiting approval"
          : "Your access request is awaiting approval"
      }
    />
    <ApprovalWorkflow steps={steps} waiting />
    {canBreakGlass && (
      <Card
        title="Break glass"
        description="Grant yourself access now without waiting for an approver. The approvers above are notified and your reason is recorded in the audit log."
        footer={
          <Inline justify="end">
            <Button
              variant="destructive"
              loading={pending}
              disabledReason={
                bypassReason.trim().length < BREAK_GLASS_MIN
                  ? `Give a reason of at least ${BREAK_GLASS_MIN} characters`
                  : undefined
              }
              onClick={onBreakGlass}
            >
              Break glass
            </Button>
          </Inline>
        }
      >
        <Field label="Reason" description={`At least ${BREAK_GLASS_MIN} characters.`} wide>
          <Textarea
            rows={3}
            value={bypassReason}
            placeholder="Why can this not wait for an approver?"
            onChange={(event) => onBypassReasonChange(event.target.value)}
          />
        </Field>
      </Card>
    )}
  </Stack>
);

const AccessTypeNotice = ({ isCredential }: { isCredential: boolean }) =>
  isCredential ? (
    <Alert tone="warn" title="You are requesting the stored credential">
      Once approved you can read this account&apos;s password or key directly. That happens outside
      a session, so nothing is recorded, and a credential you copy stays valid until the account is
      rotated.
    </Alert>
  ) : (
    <Alert tone="info" title="You are requesting session access">
      Once approved you can launch sessions on this account. The credential is injected for you and
      never shown, and the session is recorded.
    </Alert>
  );

const AutoApprovalInputFields = ({
  inputs,
  values,
  onChange
}: {
  inputs: TAutoApprovalInputDetails[];
  values: Record<string, string>;
  onChange: (key: string, value: string) => void;
}) =>
  inputs.map((input) => {
    const key = inputKey(input);
    const ambiguous = inputs.filter(({ label }) => label === input.label).length > 1;
    return (
      <Field
        key={key}
        label={ambiguous ? `${input.label} from ${input.connectionName}` : input.label}
        optional
        wide
        description="Requests are approved instantly when the linked record passes this folder's auto-approval rules."
      >
        <Input
          maxLength={2048}
          placeholder={input.placeholder}
          value={values[key] ?? ""}
          onChange={(event) => onChange(key, event.target.value)}
        />
      </Field>
    );
  });

type RequestDraft = {
  reason: string;
  duration: string;
  breakGlass: boolean;
  inputs: Record<string, string>;
};

const EMPTY_DRAFT: RequestDraft = {
  reason: "",
  duration: "1h",
  breakGlass: false,
  inputs: {}
};

type AccountApprovers = ReturnType<PamAccessAdapter["useAccountApprovers"]>["data"];

type RequestContext = {
  target: RequestTarget | null;
  account: TPamAccountListItem | null;
  accessType: PamAccessType;
  isCredential: boolean;
  approvers: AccountApprovers;
  loaded: boolean;
  pendingRequestId?: string | null;
  meta?: TPamAccountTypeMetadata;
  title: ReactNode;
  overview: ReactNode;
};

const isDraftDirty = (draft: RequestDraft, defaultDuration: string) =>
  Boolean(
    draft.reason.trim() ||
    draft.duration !== defaultDuration ||
    draft.breakGlass ||
    Object.values(draft.inputs).some((value) => value.trim())
  );

const breakGlassIsOnlyWayIn = (account: TPamAccountListItem | null, approvers: AccountApprovers) =>
  Boolean(
    account?.canBreakGlass &&
    approvers &&
    !approvers.autoApprovalOnly &&
    !approvers.steps.some((step) => step.approvers.length > 0)
  );

const validateDraft = (draft: RequestDraft, breakGlass: boolean, requireReason: boolean) => {
  const trimmed = draft.reason.trim();
  if (breakGlass && trimmed.length < BREAK_GLASS_MIN)
    return {
      fields: { reason: `At least ${BREAK_GLASS_MIN} characters for a break-glass request` }
    };
  if (requireReason && !trimmed) return { fields: { reason: "Required" } };
  return true;
};

const requestPayload = (
  accountId: string,
  accessType: PamAccessType,
  draft: RequestDraft,
  breakGlass: boolean,
  inputs: TAutoApprovalInputDetails[] = [],
  deviceVerificationId?: string
) => {
  const autoApprovalInputs = breakGlass ? [] : toInputValues(inputs, draft.inputs);
  return {
    accountId,
    duration: draft.duration,
    reason: draft.reason.trim() || undefined,
    accessType,
    breakGlass: breakGlass || undefined,
    autoApprovalInputs: autoApprovalInputs.length ? autoApprovalInputs : undefined,
    deviceVerificationId
  };
};

const submitLabelFor = (isCredential: boolean, breakGlass: boolean) => {
  if (breakGlass) return "Break glass";
  return isCredential ? "Request credentials" : "Request session access";
};

const LoadingRequest = () => (
  <Stack gap={12}>
    <Skeleton height={64} />
    <Skeleton height={120} />
  </Stack>
);

const PendingRequestSheet = ({
  open,
  context,
  onClose,
  onGranted
}: {
  open: boolean;
  context: RequestContext;
  onClose: () => void;
  onGranted: (target: RequestTarget) => void;
}) => {
  const pamAccess = useV4Adapter("pamAccess");
  const breakGlass = pamAccess.useBreakGlass();
  const cancelRequest = pamAccess.useCancelAccessRequest();
  const [bypassReason, setBypassReason] = useState("");
  const [pending, setPending] = useState(false);
  const { target, account, meta, accessType, isCredential, pendingRequestId } = context;

  const close = () => {
    setBypassReason("");
    onClose();
  };

  const runBreakGlass = async () => {
    if (!pendingRequestId || !target) return;
    setPending(true);
    try {
      await breakGlass.mutateAsync({
        requestId: pendingRequestId,
        bypassReason: bypassReason.trim()
      });
      saved(GRANTED_BY_BREAK_GLASS);
      close();
      onGranted(target);
    } catch (error) {
      failed("Failed to break glass", error);
    } finally {
      setPending(false);
    }
  };

  const runCancel = async () => {
    if (!pendingRequestId) return;
    setPending(true);
    try {
      await cancelRequest.mutateAsync({ requestId: pendingRequestId });
      saved(isCredential ? "Credential request canceled" : "Access request canceled");
      close();
    } catch (error) {
      failed("Failed to cancel request", error);
    } finally {
      setPending(false);
    }
  };

  return (
    <Sheet open={open} onOpenChange={(next) => !next && close()}>
      <SheetContent size="xl" pending={pending}>
        <SheetAside
          mainLabel="Request"
          media={meta && <ProviderLogo icon={meta.icon} alt={meta.name} />}
          title={account?.name ?? "Account"}
          description={account?.folderName || undefined}
          badges={
            <>
              {meta && <Badge tone="outline">{meta.name}</Badge>}
              <AccessTypeBadge accessType={accessType} />
            </>
          }
        >
          {context.overview}
        </SheetAside>
        <SheetBody>
          <Stack gap={24}>
            {context.loaded ? (
              <PendingRequest
                isCredential={isCredential}
                steps={context.approvers?.steps ?? []}
                canBreakGlass={Boolean(account?.canBreakGlass && pendingRequestId)}
                bypassReason={bypassReason}
                onBypassReasonChange={setBypassReason}
                pending={pending}
                onBreakGlass={runBreakGlass}
              />
            ) : (
              <LoadingRequest />
            )}
          </Stack>
        </SheetBody>
        {pendingRequestId && (
          <SheetFooter>
            <Inline gap={8} justify="end">
              <Button variant="destructive" loading={pending} onClick={runCancel}>
                Cancel request
              </Button>
            </Inline>
          </SheetFooter>
        )}
      </SheetContent>
    </Sheet>
  );
};

const RequestFields = ({
  draft,
  onChange,
  isCredential,
  requireReason,
  breakGlassOnSubmit,
  isBreakGlassOnly,
  canBreakGlass,
  approvers,
  maxAccessDurationSeconds,
  deviceCheck
}: {
  draft: RequestDraft;
  onChange: (patch: Partial<RequestDraft>) => void;
  isCredential: boolean;
  requireReason: boolean;
  breakGlassOnSubmit: boolean;
  isBreakGlassOnly: boolean;
  canBreakGlass: boolean;
  approvers: AccountApprovers;
  maxAccessDurationSeconds: number | null;
  deviceCheck?: ReactNode;
}) => (
  <>
    <AccessTypeNotice isCredential={isCredential} />
    <Field
      label="Reason"
      name="reason"
      wide
      optional={!requireReason && !breakGlassOnSubmit}
      description={
        breakGlassOnSubmit
          ? "Sent to the approvers you skip and recorded in audit logs."
          : "Visible to approvers and recorded in audit logs."
      }
    >
      <Textarea
        rows={4}
        maxLength={500}
        value={draft.reason}
        placeholder={
          isCredential ? "Why do you need this account's credentials?" : "What are you working on?"
        }
        onChange={(event) => onChange({ reason: event.target.value })}
      />
    </Field>
    <Field
      label={isCredential ? "How long you need it" : "Requested duration"}
      wide
      description={`${
        isCredential
          ? "How long you can reveal the credential for."
          : "How long you can launch sessions for once approved."
      }${
        maxAccessDurationSeconds !== null
          ? ` This account allows up to ${formatAccessDurationLimit(maxAccessDurationSeconds)}.`
          : ""
      }`}
    >
      {/* v4-check-ignore select-option-count -- the six presets, trimmed to the account cap plus the cap itself */}
      <Select
        label="Duration"
        value={draft.duration}
        options={durationChoices(maxAccessDurationSeconds).options}
        onValueChange={(duration) => onChange({ duration })}
      />
    </Field>
    {!breakGlassOnSubmit && approvers?.autoApprovalOnly && (
      <Alert tone="warn" title="No one will review this request">
        This folder has no approvers. Your request is approved only if it passes an auto-approval
        rule when you submit it. Otherwise it&apos;s rejected immediately.
      </Alert>
    )}
    {!breakGlassOnSubmit && (
      <AutoApprovalInputFields
        inputs={approvers?.autoApprovalInputs ?? []}
        values={draft.inputs}
        onChange={(key, value) => onChange({ inputs: { ...draft.inputs, [key]: value } })}
      />
    )}
    {deviceCheck}
    <ApprovalWorkflow steps={approvers?.steps ?? []} waiting={false} />
    {canBreakGlass && (
      <Switch
        layout="row"
        label="Break glass"
        description={
          isBreakGlassOnly
            ? "Required here. The folder has no approvers and auto-approval is off for this account. Every use is audited."
            : "Grant now, skipping the approvers. Every use is audited."
        }
        checked={breakGlassOnSubmit}
        disabledReason={isBreakGlassOnly ? "Break glass is the only way in here" : undefined}
        onCheckedChange={(checked) => onChange({ breakGlass: checked })}
      />
    )}
  </>
);

const NewRequestSheet = ({
  open,
  context,
  onClose,
  onGranted
}: {
  open: boolean;
  context: RequestContext;
  onClose: () => void;
  onGranted: (target: RequestTarget) => void;
}) => {
  const createRequest = useV4Adapter("pamAccess").useCreateAccessRequest();
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [deviceVerificationId, setDeviceVerificationId] = useState<string>();
  const completed = useRef(false);
  const { target, account, accessType, isCredential, approvers } = context;
  const requireReason = Boolean(account?.requireReason);
  const requireDevicePosture = Boolean(account?.requireDevicePosture);
  const isBreakGlassOnly = breakGlassIsOnlyWayIn(account, approvers);
  const breakGlassOnSubmit = draft.breakGlass || isBreakGlassOnly;
  const maxAccessDurationSeconds = account?.maxAccessDurationSeconds ?? null;
  const defaultDuration = durationChoices(maxAccessDurationSeconds).fallback;

  useEffect(() => {
    setDraft((current) => ({ ...current, duration: defaultDuration }));
  }, [account?.id, defaultDuration]);

  const close = () => {
    setDraft(EMPTY_DRAFT);
    setDeviceVerificationId(undefined);
    onClose();
  };
  const guard = useDiscardChangesGuard({
    isDirty: isDraftDirty(draft, defaultDuration),
    onDiscard: close
  });
  const update = (patch: Partial<RequestDraft>) =>
    setDraft((current) => ({ ...current, ...patch }));

  const submitBlocker = () => {
    if (!context.loaded) return "Loading approvers";
    if (requireDevicePosture && !deviceVerificationId) return "Verify this device first";
    return undefined;
  };

  const submit = async () => {
    if (!account || !target) return;
    const { request } = await createRequest
      .mutateAsync(
        requestPayload(
          account.id,
          accessType,
          draft,
          breakGlassOnSubmit,
          approvers?.autoApprovalInputs,
          deviceVerificationId
        )
      )
      .catch(readableFailure("Couldn't submit the request"));
    completed.current = true;
    announceSubmission(request, isCredential, breakGlassOnSubmit);
    if (breakGlassOnSubmit || request?.autoApprovedAt) onGranted(target);
  };

  return (
    <>
      <MultiStep
        variant="sheet"
        completeVariant="accent"
        size="md"
        open={open}
        onOpenChange={(next) => {
          if (next) return;
          if (!completed.current) {
            guard.requestDiscard();
            return;
          }
          completed.current = false;
          close();
        }}
        title={context.title}
        description={account?.folderName || undefined}
        completeLabel={submitLabelFor(isCredential, breakGlassOnSubmit)}
        onComplete={submit}
        steps={[
          {
            title: "Request",
            completeVariant: breakGlassOnSubmit ? "destructive" : "accent",
            completeIcon: breakGlassOnSubmit ? undefined : "send",
            disabledReason: submitBlocker(),
            validate: () => validateDraft(draft, breakGlassOnSubmit, requireReason),
            content: (
              <Stack gap={24}>
                {context.overview}
                {context.loaded ? (
                  <RequestFields
                    draft={draft}
                    onChange={update}
                    isCredential={isCredential}
                    requireReason={requireReason}
                    breakGlassOnSubmit={breakGlassOnSubmit}
                    isBreakGlassOnly={isBreakGlassOnly}
                    canBreakGlass={Boolean(account?.canBreakGlass)}
                    approvers={approvers}
                    maxAccessDurationSeconds={maxAccessDurationSeconds}
                    deviceCheck={
                      requireDevicePosture &&
                      account && (
                        <Card
                          title="Device check"
                          description="Requests for this account must come from a device that passes the posture checks."
                        >
                          <DeviceVerification
                            accountId={account.id}
                            accessType={accessType}
                            forRequest
                            onVerified={setDeviceVerificationId}
                            onExpired={() => setDeviceVerificationId(undefined)}
                          />
                        </Card>
                      )
                    }
                  />
                ) : (
                  <LoadingRequest />
                )}
              </Stack>
            )
          }
        ]}
      />
      <DiscardChangesAlertDialog
        {...guard.discardDialogProps}
        description="The request you started will be lost."
      />
    </>
  );
};

export const RequestAccessSheet = ({
  target,
  onOpenChange,
  onGranted
}: {
  target: RequestTarget | null;
  onOpenChange: (open: boolean) => void;
  onGranted: (target: RequestTarget) => void;
}) => {
  const pam = useV4Adapter("pam");
  const account = target?.account ?? null;
  const accessType = target?.accessType ?? PamAccessType.Session;
  const isCredential = accessType === PamAccessType.Credential;
  const { data: accountTypes = [] } = pam.useAccountTypes();
  const meta = accountTypes.find(({ type }) => type === account?.accountType);
  const { data: approvers, isPending: approversPending } = useV4Adapter(
    "pamAccess"
  ).useAccountApprovers(account?.id, accessType);
  const isPending =
    (isCredential ? account?.credentialAccessStatus : account?.accessStatus) ===
    PamAccessStatus.Pending;

  const context: RequestContext = {
    target,
    account,
    accessType,
    isCredential,
    approvers,
    loaded: Boolean(account) && !approversPending,
    pendingRequestId: isCredential
      ? account?.credentialPendingRequestId
      : account?.pendingRequestId,
    meta,
    title: <AccessSheetTitle account={account} meta={meta} accessType={accessType} />,
    overview: <AccountOverview account={account} meta={meta} />
  };
  const close = () => onOpenChange(false);

  return (
    <>
      <PendingRequestSheet
        open={Boolean(target) && isPending}
        context={context}
        onClose={close}
        onGranted={onGranted}
      />
      <NewRequestSheet
        open={Boolean(target) && !isPending}
        context={context}
        onClose={close}
        onGranted={onGranted}
      />
    </>
  );
};

const MFA_FAILURE = {
  blocked:
    "Your browser blocked the MFA verification window. Allow popups for this site, then try again.",
  failed: "MFA verification timed out or failed. Please try again."
} as const;

const mfaSessionIdOf = (error: unknown) => {
  const data = (
    error as {
      response?: {
        data?: { error?: string; details?: { mfaSessionId?: string } };
      };
    }
  )?.response?.data;
  return data?.error === "SESSION_MFA_REQUIRED" ? data.details?.mfaSessionId : undefined;
};

const CredentialValue = ({
  label,
  value,
  secret
}: {
  label: string;
  value: string;
  secret: boolean;
}) => {
  const [revealed, toggle] = useReducer((current: boolean) => !current, false);
  return (
    <Field label={label}>
      <Input
        mono
        readOnly
        aria-label={label}
        type={secret && !revealed ? "password" : "text"}
        value={value}
        trailing={
          <Inline gap={4} wrap={false}>
            {secret && (
              <Button
                variant="ghost"
                size="icon-xs"
                iconOnly
                icon={revealed ? "eye-off" : "eye"}
                aria-label={`${revealed ? "Hide" : "Reveal"} ${label}`}
                onClick={toggle}
              />
            )}
            <Button
              variant="ghost"
              size="icon-xs"
              iconOnly
              icon="copy"
              aria-label={`Copy ${label}`}
              onClick={async () => {
                if (await copyText(value)) saved(`${label} copied to clipboard`);
              }}
            />
          </Inline>
        }
      />
    </Field>
  );
};

export const CredentialsDialog = ({
  account,
  onOpenChange
}: {
  account: TPamAccountListItem | null;
  onOpenChange: (open: boolean) => void;
}) => {
  const pam = useV4Adapter("pam");
  const pamAccess = useV4Adapter("pamAccess");
  const { data: accountTypes = [] } = pam.useAccountTypes();
  const reveal = pamAccess.useRevealCredentials();
  const runMfa = pamAccess.useMfaChallenge();
  const [reason, setReason] = useState("");
  const [credentials, setCredentials] = useState<Record<string, unknown>>();
  const [mfaError, setMfaError] = useState("");
  const [verifying, setVerifying] = useState(false);
  const [pending, setPending] = useState(false);
  const [needsDeviceCheck, setNeedsDeviceCheck] = useState(false);
  const [deviceVerificationId, setDeviceVerificationId] = useState<string>();
  const openId = useRef(account?.id);
  useEffect(() => {
    openId.current = account?.id;
  }, [account?.id]);
  const requireReason = Boolean(account?.requireReason);
  const descriptors = new Map(
    (accountTypes.find(({ type }) => type === account?.accountType)?.credentialFields ?? []).map(
      (field) => [field.key, field]
    )
  );
  const fields = Object.entries(credentials ?? {}).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0
  );

  const close = () => {
    setReason("");
    setCredentials(undefined);
    setMfaError("");
    setVerifying(false);
    setNeedsDeviceCheck(false);
    setDeviceVerificationId(undefined);
    onOpenChange(false);
  };

  const run = async (
    accountId: string,
    mfaSessionId?: string,
    verificationId = deviceVerificationId
  ): Promise<void> => {
    const stale = () => openId.current !== accountId;
    setMfaError("");
    try {
      const result = await reveal.mutateAsync({
        accountId,
        reason: reason.trim() || undefined,
        mfaSessionId,
        deviceVerificationId: verificationId
      });
      if (!stale()) setCredentials(result.credentials);
    } catch (error) {
      if (stale()) return;
      if (isDeviceVerificationRequired(error)) {
        setDeviceVerificationId(undefined);
        setNeedsDeviceCheck(true);
        return;
      }
      const challenge = mfaSessionId ? undefined : mfaSessionIdOf(error);
      if (!challenge) {
        failed("Failed to reveal credentials", error);
        return;
      }
      setVerifying(true);
      const outcome = await runMfa(challenge);
      if (stale()) return;
      setVerifying(false);
      if (outcome === "verified") await run(accountId, challenge, verificationId);
      else setMfaError(MFA_FAILURE[outcome]);
    }
  };

  const submit = async (verificationId?: string) => {
    if (!account) return;
    setPending(true);
    try {
      await run(account.id, undefined, verificationId ?? deviceVerificationId);
    } finally {
      setPending(false);
    }
  };

  const revealBlocker = () => {
    if (requireReason && !reason.trim()) return "Give a reason first";
    if (needsDeviceCheck) return "Verify this device first";
    return undefined;
  };

  return (
    <Dialog open={Boolean(account)} onOpenChange={(next) => !next && close()}>
      <DialogContent pending={pending}>
        <DialogHeader>
          <DialogTitle>Account credentials</DialogTitle>
          <DialogDescription>
            {credentials
              ? `Stored credentials for ${account?.name ?? "this account"}. Copying one takes it outside Infisical, where no session recording applies.`
              : `Every reveal of ${account?.name ?? "this account"}'s credentials is recorded in the audit log.`}
          </DialogDescription>
        </DialogHeader>
        <Stack gap={16}>
          {mfaError && (
            <Alert tone="bad" title="MFA verification incomplete">
              {mfaError}
            </Alert>
          )}
          {verifying && (
            <Alert tone="info" title="Waiting for MFA verification">
              Complete the verification in the popup window and leave this dialog open.
            </Alert>
          )}
          {credentials ? (
            <>
              {fields.length === 0 && (
                <Text muted>This account has no credential configured yet.</Text>
              )}
              {fields.map(([key, value]) => (
                <CredentialValue
                  key={key}
                  label={descriptors.get(key)?.label ?? key}
                  value={value}
                  secret={descriptors.get(key)?.secret ?? true}
                />
              ))}
            </>
          ) : (
            <form
              id="pam-reveal-credentials"
              onSubmit={(event) => {
                event.preventDefault();
                submit();
              }}
            >
              <Field label="Reason" optional={!requireReason}>
                <Textarea
                  rows={3}
                  maxLength={500}
                  value={reason}
                  placeholder="Why do you need this credential?"
                  onChange={(event) => setReason(event.target.value)}
                />
              </Field>
            </form>
          )}
          {!credentials && needsDeviceCheck && account && (
            <DeviceVerification
              accountId={account.id}
              accessType={PamAccessType.Credential}
              autoStart
              onExpired={() => setDeviceVerificationId(undefined)}
              onVerified={(verificationId) => {
                setDeviceVerificationId(verificationId);
                setNeedsDeviceCheck(false);
                submit(verificationId);
              }}
            />
          )}
        </Stack>
        <DialogFooter>
          <Button variant="ghost" onClick={close}>
            {credentials ? "Close" : "Cancel"}
          </Button>
          {!credentials && (
            <Button
              variant="accent"
              icon="eye"
              type="submit"
              form="pam-reveal-credentials"
              loading={pending || verifying}
              disabledReason={revealBlocker()}
            >
              Reveal
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
