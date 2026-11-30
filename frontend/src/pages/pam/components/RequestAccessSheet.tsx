import { useEffect, useId, useMemo, useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import {
  Clock,
  GitBranch,
  KeyRound,
  Laptop,
  ListChecks,
  Rocket,
  Send,
  ShieldAlert,
  User as UserIcon,
  Users as UsersIcon
} from "lucide-react";
import { twMerge } from "tailwind-merge";
import { z } from "zod";

import { createNotification } from "@app/components/notifications";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  FieldTitle,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  TextArea,
  Toggle
} from "@app/components/v3";
import {
  PamAccessStatus,
  PamAccessType,
  PamAccountType,
  PamApproverType,
  TAccessiblePamAccount,
  TPamApprovalWorkflowStep,
  useBreakGlassPamAccessRequest,
  useCancelPamAccessRequest,
  useCreatePamAccessRequest,
  useGetPamAccountApprovers
} from "@app/hooks/api/pam";

import { formatAccessDurationLimit, getAccessDurationOptions } from "./accessDuration";
import { AccessTypeBadge } from "./AccessTypeBadge";
import { useAccountSheetDetails } from "./accountSheetDetails";
import {
  AutoApprovalRequestInputs,
  toAutoApprovalInputValues
} from "./auto-approval/AutoApprovalRequestInputs";
import { DeviceVerification } from "./DeviceVerification";
import { PamDetailSheet } from "./PamDetailSheet";

// Reason requiredness follows the template's Require Reason policy, same as the API and CLI
const makeSchema = (requireReason: boolean, breakGlass: boolean) => {
  const { minLength, message } = (() => {
    if (breakGlass)
      return { minLength: 10, message: "At least 10 characters for a break-glass request" };
    if (requireReason) return { minLength: 1, message: "Required" };
    return { minLength: 0, message: "Required" };
  })();

  return z.object({
    duration: z.string().min(1, "Required"),
    reason: z.string().trim().min(minLength, message).max(500)
  });
};

type FormData = z.infer<ReturnType<typeof makeSchema>>;

type Props = {
  account: TAccessiblePamAccount | null;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  accessType?: PamAccessType;
  onGranted?: (account: TAccessiblePamAccount, accessType: PamAccessType) => void;
};

const ApproverChip = ({
  approver
}: {
  approver: TPamApprovalWorkflowStep["approvers"][number];
}) => {
  const Icon = approver.type === PamApproverType.Group ? UsersIcon : UserIcon;
  return (
    <span className="flex items-center gap-1.5 rounded-full border border-border bg-popover px-2.5 py-1 text-xs text-foreground">
      <Icon className="size-3.5 text-muted" />
      {approver.name}
      {approver.type === PamApproverType.Group && approver.memberCount !== undefined && (
        <span className="text-muted">· {approver.memberCount}</span>
      )}
    </span>
  );
};

const ApprovalWorkflow = ({
  accountId,
  isPending,
  accessType
}: {
  accountId?: string;
  isPending: boolean;
  accessType: PamAccessType;
}) => {
  const { data } = useGetPamAccountApprovers(accountId, accessType);
  const steps = data?.steps;
  if (!steps?.length) return null;

  return (
    <div>
      <div className="mb-2 flex items-center gap-2 text-sm font-medium text-foreground">
        <GitBranch className="size-4 text-muted" />
        Approval workflow · {steps.length} step{steps.length > 1 ? "s" : ""}
      </div>
      <div className="flex flex-col gap-3">
        {steps.map((step, idx) => (
          // Steps are ordered and have no natural id; index is the step number
          // eslint-disable-next-line react/no-array-index-key
          <div key={idx} className="flex gap-3.5 rounded-md border border-border bg-container p-4">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-full border border-danger/40 bg-danger/10">
              <Clock className="size-4 text-danger" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2.5">
                <span className="text-xs font-semibold tracking-wide text-muted">
                  STEP {idx + 1}
                </span>
                {isPending && (
                  <Badge variant="warning">
                    <Clock className="mr-1 size-3" />
                    Awaiting
                  </Badge>
                )}
              </div>
              <p className="mt-1.5 flex items-center gap-1.5 text-xs text-muted">
                <ListChecks className="size-3.5" />
                {step.requiredApprovals <= 1
                  ? "any one approves"
                  : `${step.requiredApprovals} approvals required`}
              </p>
              <div className="mt-2.5 flex flex-wrap gap-2">
                {step.approvers.map((approver) => (
                  <ApproverChip key={`${approver.type}-${approver.name}`} approver={approver} />
                ))}
              </div>
              {isPending && (
                <p className="mt-2.5 text-xs text-muted">Waiting on the approvers above.</p>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};

export const RequestAccessSheet = ({
  account,
  isOpen,
  onOpenChange,
  accessType = PamAccessType.Session,
  onGranted
}: Props) => {
  const { typeName, subtitle, metadata } = useAccountSheetDetails(account, isOpen);
  const createRequest = useCreatePamAccessRequest();
  const formId = useId();
  const breakGlass = useBreakGlassPamAccessRequest();
  const cancelRequest = useCancelPamAccessRequest();
  const [bypassReason, setBypassReason] = useState("");
  const [autoApprovalValues, setAutoApprovalValues] = useState<Record<string, string>>({});
  const isCredentialRequest = accessType === PamAccessType.Credential;
  const isPending =
    (isCredentialRequest ? account?.credentialAccessStatus : account?.accessStatus) ===
    PamAccessStatus.Pending;
  // Session and credential requests are separate rows, so break glass on the one this sheet is for.
  const pendingRequestId = isCredentialRequest
    ? account?.credentialPendingRequestId
    : account?.pendingRequestId;
  const canBreakGlass = Boolean(account?.canBreakGlass && pendingRequestId);
  const requireReason = Boolean(account?.requireReason);
  const { data: approverData } = useGetPamAccountApprovers(account?.id, accessType);
  // With no approvers and no auto-approval rules that apply, break glass is the only way in
  const isBreakGlassOnly = Boolean(
    account?.canBreakGlass &&
    approverData &&
    !approverData.autoApprovalOnly &&
    !approverData.steps.some((step) => step.approvers.length > 0)
  );
  const [breakGlassChosen, setBreakGlassChosen] = useState(false);
  const requireDevicePosture = Boolean(account?.requireDevicePosture);
  const [deviceVerificationId, setDeviceVerificationId] = useState<string>();
  const isDeviceBlocking = requireDevicePosture && !deviceVerificationId;
  const breakGlassOnSubmit = breakGlassChosen || isBreakGlassOnly;
  const offersDeviceAutoApproval =
    !requireDevicePosture &&
    !breakGlassOnSubmit &&
    Boolean(approverData?.autoApprovalDevicePosture);
  const checksDeviceForAutoApproval =
    !breakGlassOnSubmit && Boolean(approverData?.autoApprovalDevicePosture);
  const showsDeviceCheck = requireDevicePosture || offersDeviceAutoApproval;

  useEffect(() => {
    setDeviceVerificationId(undefined);
  }, [checksDeviceForAutoApproval]);

  useEffect(() => {
    if (!showsDeviceCheck) setDeviceVerificationId(undefined);
  }, [showsDeviceCheck]);

  const requestLabel = isCredentialRequest ? "Request credentials" : "Request session access";
  const submitLabel = breakGlassOnSubmit ? "Break glass" : requestLabel;
  const schema = useMemo(
    () => makeSchema(requireReason, breakGlassOnSubmit),
    [requireReason, breakGlassOnSubmit]
  );

  const maxAccessDurationSeconds = account?.maxAccessDurationSeconds ?? null;
  const durationOptions = useMemo(
    () => getAccessDurationOptions(maxAccessDurationSeconds),
    [maxAccessDurationSeconds]
  );
  const defaultDuration = durationOptions.some((opt) => opt.value === "1h")
    ? "1h"
    : durationOptions[durationOptions.length - 1].value;

  const {
    control,
    handleSubmit,
    reset,
    getValues,
    formState: { isDirty }
  } = useForm<FormData>({
    resolver: zodResolver(schema),
    defaultValues: { duration: defaultDuration, reason: "" }
  });

  useEffect(() => {
    reset({ duration: defaultDuration, reason: "" });
  }, [account?.id]);

  useEffect(() => {
    if (!durationOptions.some((opt) => opt.value === getValues("duration"))) {
      reset({ duration: defaultDuration, reason: getValues("reason") });
    }
  }, [durationOptions, defaultDuration]);

  const autoApprovalInputDetails = approverData?.autoApprovalInputs ?? [];
  const hasAutoApprovalValues = Object.values(autoApprovalValues).some((value) => value.trim());

  const handleOpenChange = (open: boolean) => {
    if (!open) {
      reset({ duration: defaultDuration, reason: "" });
      setBypassReason("");
      setBreakGlassChosen(false);
      setAutoApprovalValues({});
      setDeviceVerificationId(undefined);
    }
    onOpenChange(open);
  };

  const onCancelRequest = () => {
    if (!pendingRequestId) return;
    cancelRequest.mutate(
      { requestId: pendingRequestId },
      {
        onSuccess: () => {
          createNotification({
            text: isCredentialRequest ? "Credential request canceled" : "Access request canceled",
            type: "success"
          });
          handleOpenChange(false);
        }
      }
    );
  };

  const onBreakGlass = () => {
    if (!pendingRequestId) return;
    breakGlass.mutate(
      { requestId: pendingRequestId, bypassReason: bypassReason.trim() },
      {
        onSuccess: () => {
          createNotification({
            text: "Access granted. The approvers you skipped have been notified.",
            type: "success"
          });
          setBypassReason("");
          onOpenChange(false);
          if (account) onGranted?.(account, accessType);
        }
      }
    );
  };

  const onSubmit = (data: FormData) => {
    if (!account) return;
    const autoApprovalInputs = breakGlassOnSubmit
      ? []
      : toAutoApprovalInputValues(autoApprovalInputDetails, autoApprovalValues);

    createRequest.mutate(
      {
        accountId: account.id,
        duration: data.duration,
        reason: data.reason || undefined,
        accessType,
        breakGlass: breakGlassOnSubmit || undefined,
        autoApprovalInputs: autoApprovalInputs.length ? autoApprovalInputs : undefined,
        deviceVerificationId:
          breakGlassOnSubmit && !requireDevicePosture ? undefined : deviceVerificationId
      },
      {
        onSuccess: ({ request }) => {
          const outcome = request?.autoApproval;
          const approvingRule = outcome?.rules.find((rule) => rule.id === outcome.approvedByRuleId);
          // The rule that came closest to passing best reflects what the requester was going for
          const closestRule = outcome?.rules
            .map((rule) => ({
              rule,
              failed: rule.conditions.filter((condition) => !condition.passed).length,
              passed: rule.conditions.filter((condition) => condition.passed).length
            }))
            .sort((a, b) => a.failed - b.failed || b.passed - a.passed)[0]?.rule;
          const firstFailure = closestRule?.conditions.find(
            (condition) => !condition.passed && condition.reason
          )?.reason;

          let text = isCredentialRequest
            ? "Credential access request submitted"
            : "Access request submitted";
          let type: "success" | "info" = "success";
          if (breakGlassOnSubmit) {
            text = "Access granted. The approvers you skipped have been notified.";
          } else if (request?.autoApprovedAt) {
            text = `Access approved by the auto-approval rule "${approvingRule?.name ?? "auto-approval"}"`;
          } else if (outcome && closestRule) {
            text = firstFailure
              ? `${text}. It wasn't auto-approved: ${firstFailure}`
              : `${text}. It wasn't auto-approved`;
            type = "info";
          }

          createNotification({ text, type });
          reset({ duration: defaultDuration, reason: "" });
          setAutoApprovalValues({});
          setDeviceVerificationId(undefined);
          onOpenChange(false);
          if ((breakGlassOnSubmit || request?.autoApprovedAt) && account) {
            onGranted?.(account, accessType);
          }
        }
      }
    );
  };

  return (
    <PamDetailSheet
      isOpen={isOpen}
      onOpenChange={handleOpenChange}
      isLoading={!account}
      accountType={account?.accountType as PamAccountType}
      title={account?.name}
      subtitle={subtitle}
      typeBadge={typeName}
      badges={<AccessTypeBadge accessType={accessType} />}
      metadata={metadata}
      isDirty={(isDirty || hasAutoApprovalValues) && !isPending}
      contentFooter={
        isPending ? (
          pendingRequestId && (
            <Button
              type="button"
              variant="danger"
              isPending={cancelRequest.isPending}
              onClick={onCancelRequest}
            >
              Cancel Request
            </Button>
          )
        ) : (
          <>
            <Button type="button" variant="ghost" onClick={() => handleOpenChange(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              form={formId}
              variant={breakGlassOnSubmit ? "danger" : "pam"}
              isPending={createRequest.isPending}
              isDisabled={isDeviceBlocking}
            >
              {!breakGlassOnSubmit && <Send className="mr-1.5 size-4" />}
              {submitLabel}
            </Button>
          </>
        )
      }
    >
      <div className="flex h-full flex-1 flex-col p-6">
        {isPending ? (
          <div className="flex flex-1 flex-col gap-6">
            <div className="flex items-center gap-2.5 rounded-md border border-border bg-container px-4 py-3">
              <Clock className="size-4 shrink-0 text-warning" />
              <p className="text-sm text-foreground">
                {isCredentialRequest
                  ? "Your credential request is awaiting approval."
                  : "Your access request is awaiting approval."}
              </p>
            </div>
            <ApprovalWorkflow accountId={account?.id} isPending accessType={accessType} />
            {canBreakGlass && (
              <Card>
                <CardHeader className="border-b">
                  <CardTitle className="text-base">
                    <ShieldAlert className="size-4 shrink-0 text-danger" />
                    Break glass
                  </CardTitle>
                  <CardDescription>
                    Grant yourself access now without waiting for an approver. Use this only in an
                    emergency: the approvers above are notified immediately and the reason you give
                    is recorded in the audit log.
                  </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-4">
                  <Field>
                    <FieldLabel>
                      Reason <span className="text-danger">*</span>
                    </FieldLabel>
                    <FieldContent>
                      <TextArea
                        rows={3}
                        value={bypassReason}
                        onChange={(e) => setBypassReason(e.target.value)}
                        placeholder="Why can this not wait for an approver?"
                      />
                      <FieldDescription>At least 10 characters.</FieldDescription>
                    </FieldContent>
                  </Field>
                  <Button
                    variant="danger"
                    className="self-end"
                    isDisabled={bypassReason.trim().length < 10}
                    isPending={breakGlass.isPending}
                    onClick={onBreakGlass}
                  >
                    Break glass
                  </Button>
                </CardContent>
              </Card>
            )}
          </div>
        ) : (
          <form id={formId} onSubmit={handleSubmit(onSubmit)} className="flex flex-1 flex-col">
            <div className="flex flex-1 flex-col gap-6">
              {isCredentialRequest ? (
                <Alert variant="warning">
                  <KeyRound />
                  <AlertTitle>You are requesting the stored credential</AlertTitle>
                  <AlertDescription>
                    Once approved you can read this account&apos;s password or key directly. That
                    happens outside a session, so nothing is recorded, and a credential you copy
                    stays valid until the account is rotated.
                  </AlertDescription>
                </Alert>
              ) : (
                <Alert variant="info">
                  <Rocket />
                  <AlertTitle>You are requesting session access</AlertTitle>
                  <AlertDescription>
                    Once approved you can launch sessions on this account. The credential is
                    injected for you and never shown, and the session is recorded.
                  </AlertDescription>
                </Alert>
              )}
              <Controller
                control={control}
                name="reason"
                render={({ field, fieldState }) => (
                  <Field>
                    <FieldLabel>
                      Reason{" "}
                      {(requireReason || breakGlassOnSubmit) && (
                        <span className="text-danger">*</span>
                      )}
                    </FieldLabel>
                    <FieldContent>
                      <TextArea
                        {...field}
                        rows={4}
                        placeholder={
                          isCredentialRequest
                            ? "Why do you need this account's credentials?"
                            : "What are you working on?"
                        }
                        isError={!!fieldState.error}
                      />
                      <FieldDescription>
                        {breakGlassOnSubmit
                          ? "Sent to the approvers you skip and recorded in audit logs."
                          : "Will be visible to approvers and recorded in audit logs."}
                      </FieldDescription>
                      <FieldError>{fieldState.error?.message}</FieldError>
                    </FieldContent>
                  </Field>
                )}
              />
              <Controller
                control={control}
                name="duration"
                render={({ field }) => (
                  <Field>
                    <FieldLabel>
                      {isCredentialRequest ? "How long you need it" : "Requested duration"}
                    </FieldLabel>
                    <FieldContent>
                      <Select value={field.value} onValueChange={field.onChange}>
                        <SelectTrigger className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent position="popper">
                          {durationOptions.map((opt) => (
                            <SelectItem key={opt.value} value={opt.value}>
                              {opt.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <FieldDescription>
                        {isCredentialRequest
                          ? "How long you can reveal the credential for."
                          : "How long you can launch sessions for once approved."}
                        {maxAccessDurationSeconds !== null &&
                          ` This account allows up to ${formatAccessDurationLimit(maxAccessDurationSeconds)}.`}
                      </FieldDescription>
                    </FieldContent>
                  </Field>
                )}
              />
              {!breakGlassOnSubmit && approverData?.autoApprovalOnly && (
                <Alert variant="warning">
                  <ShieldAlert />
                  <AlertTitle>No one will review this request</AlertTitle>
                  <AlertDescription>
                    This folder has no approvers. Your request is approved only if it passes an
                    auto-approval rule when you submit it. Otherwise it&apos;s rejected immediately.
                  </AlertDescription>
                </Alert>
              )}
              {!breakGlassOnSubmit && autoApprovalInputDetails.length > 0 && (
                <AutoApprovalRequestInputs
                  inputs={autoApprovalInputDetails}
                  values={autoApprovalValues}
                  onChange={setAutoApprovalValues}
                />
              )}
              {showsDeviceCheck && account && (
                <Card className="p-4">
                  <Field>
                    <FieldContent>
                      <FieldTitle className="flex items-center gap-2">
                        <Laptop className="size-4 shrink-0 text-product-pam" />
                        Device Check
                      </FieldTitle>
                      <FieldDescription>
                        {requireDevicePosture
                          ? "Requests for this account must come from a device that passes the posture checks."
                          : "Optional. A device that passes the posture checks can be approved automatically."}
                      </FieldDescription>
                    </FieldContent>
                    <DeviceVerification
                      key={String(checksDeviceForAutoApproval)}
                      accountId={account.id}
                      accessType={accessType}
                      forAutoApproval={checksDeviceForAutoApproval}
                      forRequest
                      onVerified={setDeviceVerificationId}
                      onExpired={() => setDeviceVerificationId(undefined)}
                      isOptional={!requireDevicePosture}
                      skipHint={
                        approverData?.autoApprovalOnly
                          ? "This folder has no approvers, so a request from a device that doesn't pass is rejected."
                          : "Skip this and the request goes to the approvers."
                      }
                    />
                  </Field>
                </Card>
              )}
              <ApprovalWorkflow accountId={account?.id} isPending={false} accessType={accessType} />
              {account?.canBreakGlass && (
                <Card
                  className={twMerge("p-4", breakGlassOnSubmit && "border-danger/40 bg-danger/5")}
                >
                  <Field orientation="horizontal" className="items-center!">
                    <FieldContent>
                      <FieldTitle className="flex items-center gap-2">
                        <ShieldAlert className="size-4 shrink-0 text-danger" />
                        Break Glass
                      </FieldTitle>
                      <FieldDescription>
                        {isBreakGlassOnly
                          ? "Required here. The folder has no approvers. Auto-approval is off for this account. Every use is audited."
                          : "Grant now, skipping the approvers. Every use is audited."}
                      </FieldDescription>
                    </FieldContent>
                    <Toggle
                      checked={breakGlassOnSubmit}
                      variant="danger"
                      disabled={isBreakGlassOnly}
                      onCheckedChange={setBreakGlassChosen}
                    />
                  </Field>
                </Card>
              )}
            </div>
          </form>
        )}
      </div>
    </PamDetailSheet>
  );
};
