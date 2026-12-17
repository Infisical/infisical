import { useEffect, useRef } from "react";
import { Controller, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { addDays, format } from "date-fns";
import {
  AlertTriangleIcon,
  CheckIcon,
  ClipboardListIcon,
  ExternalLinkIcon,
  InfoIcon,
  LoaderIcon,
  PencilIcon
} from "lucide-react";
import { z } from "zod";

import { copyToClipboardOrNotify, createNotification } from "@app/components/notifications";
import {
  Alert,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  CopyButton,
  Detail,
  DetailGroup,
  DetailLabel,
  DetailValue,
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DiscardChangesAlertDialog,
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  IconButton,
  Input,
  Toggle,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import { useOrganization, useProject } from "@app/context";
import { useTimedReset } from "@app/hooks";
import {
  CaRenewalStatus,
  CaStatus,
  CaType,
  InternalCaType,
  useGetCa,
  useGetCaAutoRenewal,
  useUpdateCa,
  useUpdateCaAutoRenewal
} from "@app/hooks/api";
import { caStatusToNameMap, caTypeToNameMap } from "@app/hooks/api/ca/constants";
import { caKeys } from "@app/hooks/api/ca/queries";
import { TInternalCertificateAuthority } from "@app/hooks/api/ca/types";
import {
  certKeyAlgorithmToNameMap,
  compositeClassicalKeyNameMap
} from "@app/hooks/api/certificates/constants";
import { PkiResourceType } from "@app/hooks/api/pkiResourceAccess/types";
import { CertKeySource, certKeySourceLabels } from "@app/hooks/api/signers";
import { useDiscardChangesGuard } from "@app/hooks/useDiscardChangesGuard";
import { usePopUp } from "@app/hooks/usePopUp";

import { usePkiDetailGates } from "../../components/PkiResourceAccess";

type Props = {
  caId: string;
};

const getStatusVariant = (status: CaStatus) => {
  switch (status) {
    case CaStatus.ACTIVE:
      return "success";
    case CaStatus.PENDING_CERTIFICATE:
      return "warning";
    case CaStatus.DISABLED:
      return "danger";
    default:
      return "neutral";
  }
};

const caSettingsSchema = z
  .object({
    hasDeleteProtection: z.boolean(),
    autoRenewalEnabled: z.boolean(),
    autoRenewalDaysBeforeExpiry: z.coerce.number()
  })
  .superRefine((data, ctx) => {
    if (
      data.autoRenewalEnabled &&
      (data.autoRenewalDaysBeforeExpiry < 1 || data.autoRenewalDaysBeforeExpiry > 30)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["autoRenewalDaysBeforeExpiry"],
        message: "Must be between 1 and 30 days"
      });
    }
  });

type CaSettingsFormData = z.infer<typeof caSettingsSchema>;

export const CaDetailsSection = ({ caId }: Props) => {
  const { currentOrg } = useOrganization();
  const { currentProject } = useProject();
  const queryClient = useQueryClient();
  const [, isCopyingId, setCopyTextId] = useTimedReset<string>({
    initialState: "Copy ID to clipboard"
  });
  const [, isCopyingKeyArn, setCopyTextKeyArn] = useTimedReset<string>({
    initialState: "Copy ARN to clipboard"
  });
  const { popUp, handlePopUpToggle } = usePopUp(["editSettings"] as const);
  const { caps, editReason, deleteReason } = usePkiDetailGates(
    PkiResourceType.CertificateAuthority,
    caId
  );

  const { data } = useGetCa({
    caId,
    type: CaType.INTERNAL
  });

  const ca = data as TInternalCertificateAuthority;

  const { data: parentCaData } = useGetCa({
    caId: ca?.configuration?.parentCaId || "",
    type: CaType.INTERNAL,
    options: {
      enabled: Boolean(ca?.configuration?.parentCaId)
    }
  });

  const parentCa = parentCaData as TInternalCertificateAuthority | undefined;

  const isHsmBacked = ca?.configuration?.keySource === CertKeySource.Hsm;

  const isAwsKmsBacked = ca?.configuration?.keySource === CertKeySource.AwsKms;
  const classicalKeyLabelPrefix = ca?.configuration?.postQuantumExternalKeyId
    ? `${(compositeClassicalKeyNameMap as Record<string, string>)[ca.configuration.keyAlgorithm]} `
    : "";

  const { data: autoRenewal } = useGetCaAutoRenewal(caId, {
    enabled:
      Boolean(caId) &&
      (ca?.status === CaStatus.ACTIVE || ca?.status === CaStatus.PENDING_CERTIFICATE)
  });

  const prevStatusRef = useRef(autoRenewal?.lastRenewalStatus);
  useEffect(() => {
    const prevStatus = prevStatusRef.current;
    const currentStatus = autoRenewal?.lastRenewalStatus;
    prevStatusRef.current = currentStatus;

    if (
      prevStatus === CaRenewalStatus.PENDING &&
      currentStatus &&
      currentStatus !== CaRenewalStatus.PENDING
    ) {
      queryClient.invalidateQueries({ queryKey: caKeys.getCaById(caId) });
      queryClient.invalidateQueries({ queryKey: caKeys.getCaCerts(caId) });
      queryClient.invalidateQueries({ queryKey: caKeys.getCaCert(caId) });
      queryClient.invalidateQueries({
        queryKey: caKeys.listCasByTypeAndProjectId(CaType.INTERNAL)
      });
    }
  }, [autoRenewal?.lastRenewalStatus, caId, currentProject.id, queryClient]);

  const { mutateAsync: updateAutoRenewal } = useUpdateCaAutoRenewal();
  const { mutateAsync: updateCa } = useUpdateCa();

  const {
    control,
    handleSubmit,
    reset,
    watch,
    formState: { isSubmitting, isDirty }
  } = useForm<CaSettingsFormData>({
    resolver: zodResolver(caSettingsSchema),
    values: {
      hasDeleteProtection: ca?.hasDeleteProtection ?? false,
      autoRenewalEnabled: autoRenewal?.autoRenewalEnabled ?? false,
      autoRenewalDaysBeforeExpiry: autoRenewal?.autoRenewalDaysBeforeExpiry ?? 30
    }
  });

  const watchEnabled = watch("autoRenewalEnabled");

  const closeSettings = () => {
    reset();
    handlePopUpToggle("editSettings", false);
  };

  const { confirmDiscard, isDiscardDialogOpen, requestDiscard, setIsDiscardDialogOpen } =
    useDiscardChangesGuard({ isDirty, onDiscard: closeSettings });

  if (!ca) {
    return <div />;
  }

  const showAutoRenewal =
    (ca.status === CaStatus.ACTIVE || ca.status === CaStatus.PENDING_CERTIFICATE) && autoRenewal;

  const onSettingsSubmit = async ({
    hasDeleteProtection,
    autoRenewalEnabled,
    autoRenewalDaysBeforeExpiry
  }: CaSettingsFormData) => {
    if (
      showAutoRenewal &&
      (autoRenewalEnabled !== autoRenewal.autoRenewalEnabled ||
        (autoRenewalEnabled &&
          autoRenewalDaysBeforeExpiry !== autoRenewal.autoRenewalDaysBeforeExpiry))
    ) {
      await updateAutoRenewal({
        caId,
        autoRenewalEnabled,
        ...(autoRenewalEnabled && { autoRenewalDaysBeforeExpiry })
      });
    }
    if (hasDeleteProtection !== ca.hasDeleteProtection) {
      await updateCa({ id: caId, type: CaType.INTERNAL, hasDeleteProtection });
    }
    createNotification({
      text: "Certificate authority settings updated",
      type: "success"
    });
    handlePopUpToggle("editSettings", false);
  };

  const getNextRenewalDate = () => {
    if (
      !autoRenewal?.autoRenewalEnabled ||
      !autoRenewal.autoRenewalDaysBeforeExpiry ||
      !ca.configuration.notAfter
    ) {
      return null;
    }
    return addDays(new Date(ca.configuration.notAfter), -autoRenewal.autoRenewalDaysBeforeExpiry);
  };

  return (
    <>
      <Card className="w-full">
        <CardHeader className="border-b">
          <CardTitle>Details</CardTitle>
          <CardDescription>Certificate authority details</CardDescription>
          <CardAction>
            <Tooltip open={editReason ? undefined : false}>
              <TooltipTrigger asChild>
                {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex */}
                <span tabIndex={editReason ? 0 : undefined}>
                  <IconButton
                    aria-label="Edit certificate authority settings"
                    variant="outline"
                    size="xs"
                    isDisabled={Boolean(editReason)}
                    onClick={() => handlePopUpToggle("editSettings", true)}
                  >
                    <PencilIcon />
                  </IconButton>
                </span>
              </TooltipTrigger>
              <TooltipContent side="left">{editReason}</TooltipContent>
            </Tooltip>
          </CardAction>
        </CardHeader>
        <CardContent>
          <DetailGroup>
            <Detail>
              <DetailLabel>CA Type</DetailLabel>
              <DetailValue>{caTypeToNameMap[ca.configuration.type]}</DetailValue>
            </Detail>

            <Detail>
              <DetailLabel>CA ID</DetailLabel>
              <DetailValue className="flex items-center gap-x-1">
                <span className="break-all">{ca.id}</span>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <IconButton
                      variant="ghost"
                      size="xs"
                      onClick={async () => {
                        if (!(await copyToClipboardOrNotify(ca.id))) return;
                        setCopyTextId("Copied");
                      }}
                    >
                      {isCopyingId ? <CheckIcon /> : <ClipboardListIcon className="text-label" />}
                    </IconButton>
                  </TooltipTrigger>
                  <TooltipContent>{isCopyingId ? "Copied" : "Copy ID to clipboard"}</TooltipContent>
                </Tooltip>
              </DetailValue>
            </Detail>

            {ca.configuration.type === InternalCaType.INTERMEDIATE &&
              ca.status !== CaStatus.PENDING_CERTIFICATE && (
                <Detail>
                  <DetailLabel>Parent CA</DetailLabel>
                  <DetailValue className="flex items-center gap-x-1">
                    {ca.configuration.parentCaId ? (
                      <Badge variant="neutral" asChild>
                        <Link
                          to="/organizations/$orgId/cert-manager/ca/$caId"
                          params={{
                            orgId: currentOrg.id,
                            caId: ca.configuration.parentCaId
                          }}
                        >
                          {parentCa?.name || ca.configuration.parentCaId}
                          <ExternalLinkIcon />
                        </Link>
                      </Badge>
                    ) : (
                      <span className="break-all">N/A - External Parent CA</span>
                    )}
                  </DetailValue>
                </Detail>
              )}

            <Detail>
              <DetailLabel>Name</DetailLabel>
              <DetailValue>{ca.name}</DetailValue>
            </Detail>

            <Detail>
              <DetailLabel>Status</DetailLabel>
              <DetailValue>
                <Badge variant={getStatusVariant(ca.status)}>{caStatusToNameMap[ca.status]}</Badge>
              </DetailValue>
            </Detail>

            <Detail>
              <DetailLabel>Key Algorithm</DetailLabel>
              <DetailValue>{certKeyAlgorithmToNameMap[ca.configuration.keyAlgorithm]}</DetailValue>
            </Detail>

            <Detail>
              <DetailLabel>Key Source</DetailLabel>
              <DetailValue>
                <Badge variant={isHsmBacked || isAwsKmsBacked ? "info" : "neutral"}>
                  {certKeySourceLabels[ca.configuration.keySource ?? CertKeySource.Infisical]}
                </Badge>
              </DetailValue>
            </Detail>

            {isHsmBacked && (
              <>
                <Detail>
                  <DetailLabel>HSM Connector</DetailLabel>
                  <DetailValue className="break-all">
                    {ca.configuration.hsmConnectorName ?? ca.configuration.hsmConnectorId ?? "-"}
                  </DetailValue>
                </Detail>
                {ca.configuration.postQuantumExternalKeyId && (
                  <Detail>
                    <DetailLabel>HSM ML-DSA Key Label</DetailLabel>
                    <DetailValue className="font-mono break-all">
                      {ca.configuration.postQuantumExternalKeyId}
                    </DetailValue>
                  </Detail>
                )}
                {ca.configuration.externalKeyId && (
                  <Detail>
                    <DetailLabel>HSM {classicalKeyLabelPrefix}Key Label</DetailLabel>
                    <DetailValue className="font-mono break-all">
                      {ca.configuration.externalKeyId}
                    </DetailValue>
                  </Detail>
                )}
              </>
            )}

            {isAwsKmsBacked && (
              <>
                <Detail>
                  <DetailLabel>AWS Connection</DetailLabel>
                  <DetailValue className="break-all">
                    {ca.configuration.appConnectionName ?? ca.configuration.appConnectionId ?? "-"}
                  </DetailValue>
                </Detail>
                {ca.configuration.externalKeyId && (
                  <>
                    <Detail>
                      <DetailLabel>Region</DetailLabel>
                      <DetailValue>{ca.configuration.region ?? "-"}</DetailValue>
                    </Detail>
                    {ca.configuration.postQuantumExternalKeyId && (
                      <Detail>
                        <DetailLabel>ML-DSA Key ARN</DetailLabel>
                        <DetailValue className="flex items-center gap-x-1">
                          <span className="break-all">
                            {ca.configuration.postQuantumExternalKeyId}
                          </span>
                          <CopyButton
                            className="shrink-0"
                            value={ca.configuration.postQuantumExternalKeyId}
                            ariaLabel="Copy ML-DSA key ARN"
                          />
                        </DetailValue>
                      </Detail>
                    )}
                    <Detail>
                      <DetailLabel>{classicalKeyLabelPrefix}Key ARN</DetailLabel>
                      <DetailValue className="flex items-center gap-x-1">
                        <span className="break-all">{ca.configuration.externalKeyId}</span>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <IconButton
                              variant="ghost"
                              size="xs"
                              aria-label="Copy key ARN"
                              onClick={async () => {
                                const keyArn = ca.configuration.externalKeyId as string;
                                if (!(await copyToClipboardOrNotify(keyArn))) return;
                                setCopyTextKeyArn("Copied");
                              }}
                            >
                              {isCopyingKeyArn ? (
                                <CheckIcon />
                              ) : (
                                <ClipboardListIcon className="text-label" />
                              )}
                            </IconButton>
                          </TooltipTrigger>
                          <TooltipContent>
                            {isCopyingKeyArn ? "Copied" : "Copy ARN to clipboard"}
                          </TooltipContent>
                        </Tooltip>
                      </DetailValue>
                    </Detail>
                  </>
                )}
              </>
            )}

            <Detail>
              <DetailLabel>Delete Protection</DetailLabel>
              <DetailValue>
                <Badge variant={ca.hasDeleteProtection ? "success" : "neutral"}>
                  {ca.hasDeleteProtection ? "Enabled" : "Disabled"}
                </Badge>
              </DetailValue>
            </Detail>

            {showAutoRenewal && (
              <>
                <Detail>
                  <DetailLabel>Auto-Renewal</DetailLabel>
                  <DetailValue>
                    <Badge variant={autoRenewal.autoRenewalEnabled ? "success" : "neutral"}>
                      {autoRenewal.autoRenewalEnabled ? "Enabled" : "Disabled"}
                    </Badge>
                  </DetailValue>
                </Detail>

                {autoRenewal.lastRenewalAt && (
                  <Detail>
                    <DetailLabel>Last Renewal</DetailLabel>
                    <DetailValue>
                      {format(new Date(autoRenewal.lastRenewalAt), "MMM d, yyyy 'at' h:mm a")}
                    </DetailValue>
                  </Detail>
                )}

                {autoRenewal.lastRenewalStatus && (
                  <Detail>
                    <DetailLabel>Last Installation Status</DetailLabel>
                    <DetailValue>
                      {autoRenewal.lastRenewalStatus === CaRenewalStatus.FAILED &&
                      autoRenewal.lastRenewalMessage ? (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Badge variant="danger">Failed</Badge>
                          </TooltipTrigger>
                          <TooltipContent side="right" className="max-w-md break-words">
                            {autoRenewal.lastRenewalMessage}
                          </TooltipContent>
                        </Tooltip>
                      ) : (
                        <Badge
                          variant={(() => {
                            if (autoRenewal.lastRenewalStatus === CaRenewalStatus.SUCCESS)
                              return "success";
                            if (autoRenewal.lastRenewalStatus === CaRenewalStatus.PENDING)
                              return "info";
                            return "danger";
                          })()}
                        >
                          {autoRenewal.lastRenewalStatus === CaRenewalStatus.PENDING
                            ? "Installing..."
                            : autoRenewal.lastRenewalStatus.charAt(0).toUpperCase() +
                              autoRenewal.lastRenewalStatus.slice(1)}
                        </Badge>
                      )}
                    </DetailValue>
                  </Detail>
                )}
              </>
            )}
          </DetailGroup>

          {showAutoRenewal && autoRenewal.lastRenewalStatus === CaRenewalStatus.PENDING && (
            <Alert variant="info" className="mt-2">
              <LoaderIcon className="animate-spin" />
              <AlertTitle>Certificate installation in progress...</AlertTitle>
            </Alert>
          )}

          {showAutoRenewal &&
            autoRenewal.lastRenewalStatus !== CaRenewalStatus.PENDING &&
            autoRenewal.autoRenewalEnabled &&
            (autoRenewal.lastRenewalStatus === CaRenewalStatus.FAILED &&
            autoRenewal.lastRenewalMessage ? (
              <Alert className="mt-2 border-warning/20 bg-warning/5 text-warning">
                <AlertTriangleIcon />
                <AlertTitle>Last renewal failed: {autoRenewal.lastRenewalMessage}</AlertTitle>
              </Alert>
            ) : (
              (() => {
                const nextRenewalDate = getNextRenewalDate();
                if (!nextRenewalDate) return null;
                return (
                  <Alert variant="info" className="mt-2">
                    <InfoIcon />
                    <AlertTitle>
                      Next auto-renewal: {format(nextRenewalDate, "MMM d, yyyy")}
                    </AlertTitle>
                  </Alert>
                );
              })()
            ))}
        </CardContent>
      </Card>

      <Dialog
        open={popUp.editSettings.isOpen}
        onOpenChange={(isOpen) => {
          if (isOpen) handlePopUpToggle("editSettings", true);
          else requestDiscard();
        }}
      >
        <DialogContent isPending={isSubmitting}>
          <DialogHeader>
            <DialogTitle>Edit Settings</DialogTitle>
          </DialogHeader>
          <form className="flex flex-col gap-6" onSubmit={handleSubmit(onSettingsSubmit)}>
            <Controller
              control={control}
              name="hasDeleteProtection"
              render={({ field: { value, onChange } }) => (
                <Field orientation="horizontal">
                  <FieldContent>
                    <FieldLabel htmlFor="delete-protection-enabled">Delete Protection</FieldLabel>
                    <FieldDescription>
                      Prevents this certificate authority from being deleted until turned off.
                    </FieldDescription>
                  </FieldContent>
                  <Tooltip open={caps?.canDelete ? false : undefined}>
                    <TooltipTrigger asChild>
                      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex */}
                      <span tabIndex={caps?.canDelete ? undefined : 0}>
                        <Toggle
                          id="delete-protection-enabled"
                          variant="project"
                          checked={value}
                          disabled={!caps?.canDelete}
                          onCheckedChange={onChange}
                        />
                      </span>
                    </TooltipTrigger>
                    <TooltipContent side="left">{deleteReason}</TooltipContent>
                  </Tooltip>
                </Field>
              )}
            />
            {showAutoRenewal && (
              <Controller
                control={control}
                name="autoRenewalEnabled"
                render={({ field: { value, onChange } }) => (
                  <Field orientation="horizontal">
                    <FieldLabel htmlFor="auto-renewal-enabled">Auto-Renewal</FieldLabel>
                    <Toggle
                      id="auto-renewal-enabled"
                      variant="project"
                      checked={value}
                      onCheckedChange={onChange}
                    />
                  </Field>
                )}
              />
            )}
            {showAutoRenewal && watchEnabled && (
              <Controller
                control={control}
                name="autoRenewalDaysBeforeExpiry"
                render={({ field, fieldState: { error } }) => (
                  <Field>
                    <FieldLabel htmlFor="auto-renewal-days-before-expiry">
                      Days Before Expiry
                    </FieldLabel>
                    <Input
                      {...field}
                      id="auto-renewal-days-before-expiry"
                      type="number"
                      min={1}
                      max={30}
                      isError={Boolean(error)}
                    />
                    <FieldDescription>
                      Number of days before certificate expiry to trigger auto-renewal
                    </FieldDescription>
                    <FieldError>{error?.message}</FieldError>
                  </Field>
                )}
              />
            )}
            <DialogFooter>
              <DialogClose asChild>
                <Button variant="ghost">Cancel</Button>
              </DialogClose>
              <Button type="submit" variant="project" isPending={isSubmitting}>
                Save
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <DiscardChangesAlertDialog
        open={isDiscardDialogOpen}
        onOpenChange={setIsDiscardDialogOpen}
        onDiscard={confirmDiscard}
        title="Discard Changes?"
        description="Your changes to this certificate authority's settings will be lost."
      />
    </>
  );
};
