import { useRef, useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Checkbox } from "@infisical/cipher/ui/checkbox";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { Stack } from "@infisical/cipher/ui/layout";
import { Loader } from "@infisical/cipher/ui/loader";
import { MultiStep, type MultiStepStep } from "@infisical/cipher/ui/multi-step";

import { CertificateSyncsUpgradeIntent } from "@app/components/license/UpgradeGate/upgrade-intents";
import { KEMP_DEFAULT_CA_NAME_SCHEMA } from "@app/components/pki-syncs/forms/schemas/kemp-loadmaster-pki-sync-destination-schema";
import {
  isPaloAltoNetworksTemplateMissing,
  PALO_ALTO_NETWORKS_TEMPLATE_REQUIRED_MESSAGE
} from "@app/components/pki-syncs/forms/schemas/palo-alto-networks-pki-sync-destination-schema";
import {
  getKeystoreFieldIssues,
  PkiSyncFormSchema,
  removeUnusedKeystoreOptions,
  type TPkiSyncForm
} from "@app/components/pki-syncs/forms/schemas/pki-sync-schema";
import {
  isPaloAltoNetworksPkiSync,
  PRESERVE_ARN_DESTINATIONS,
  PRESERVE_ITEM_ON_RENEWAL_DESTINATIONS
} from "@app/helpers/pkiSyncs";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import {
  PkiSync,
  PkiSyncExportFormat,
  WindowsCertificateStoreName
} from "@app/hooks/api/pkiSyncs/enums";
import type { TPkiSync, TPkiSyncOption } from "@app/hooks/api/pkiSyncs/types";
import { GcpCertificateManagerScope } from "@app/hooks/api/pkiSyncs/types/gcp-certificate-manager-sync";

import { useOrgId } from "../../../access/permissions";
import { readableFailure, saved } from "../../../access/toast";
import { ProviderLabel } from "../../../components/provider-label";
import { useMultiStepClose } from "../../../components/use-multi-step-close";
import { useV4Adapter } from "../../../data/adapters";
import { PLAN_LOADING_REASON, planGate } from "../../../license/plan-gate";
import { useUpgradeGate } from "../../../license/useUpgradeGate";
import { stepAside } from "../step-aside";
import { PkiSyncCertificatesFields } from "./certificates/certificates-fields";
import { PkiSyncReviewFields } from "./certificates/review-fields";
import { PkiSyncDestinationPicker } from "./destination-picker";
import { PkiSyncDestinationFields } from "./destinations/destination-fields";
import { PkiSyncTargetHostField } from "./destinations/target-host-field";
import { hasErrors, schemaErrors } from "./draft-values";
import {
  PkiSyncDraftProvider,
  type PkiSyncErrors,
  SwitchField,
  usePkiSyncDraftState
} from "./fields";
import { PkiSyncDetailsFields } from "./options/details-fields";
import { PkiSyncFieldMappingsFields } from "./options/field-mappings-fields";
import { PkiSyncHealthCheckCommandFields } from "./options/health-check-command-fields";
import { PkiSyncIisBindingsFields } from "./options/iis-bindings-fields";
import { PkiSyncOptionsFields } from "./options/options-fields";
import { PkiSyncPostSyncCommandFields } from "./options/post-sync-command-fields";
import {
  destinationNameOf,
  useCanSetHealthCheckCommand,
  useCanSetPostSyncCommand,
  usePkiSyncOption,
  usePkiSyncScope
} from "./shared";
import { pkiSyncDocsHref, pkiSyncSteps } from "./steps";

const pkiSyncDefaults = (
  destination: PkiSync,
  syncOption?: TPkiSyncOption
): Partial<TPkiSyncForm> =>
  ({
    destination,
    isAutoSyncEnabled: false,
    filters: null,
    ...(destination === PkiSync.GcpCertificateManager && {
      destinationConfig: { scope: GcpCertificateManagerScope.Default }
    }),
    ...(destination === PkiSync.WindowsCertificateStore && {
      destinationConfig: { store: WindowsCertificateStoreName.My }
    }),
    syncOptions: {
      canImportCertificates: false,
      canRemoveCertificates: destination === PkiSync.WindowsCertificateStore,
      certificateNameSchema: syncOption?.defaultCertificateNameSchema,
      ...(PRESERVE_ARN_DESTINATIONS.includes(destination) && { preserveArn: true }),
      ...(PRESERVE_ITEM_ON_RENEWAL_DESTINATIONS.includes(destination) && {
        preserveItemOnRenewal: true
      }),
      ...((destination === PkiSync.LinuxServer || destination === PkiSync.WindowsServer) && {
        exportFormat:
          destination === PkiSync.WindowsServer
            ? PkiSyncExportFormat.Pkcs12
            : PkiSyncExportFormat.Pem,
        includePrivateKey: true
      }),
      ...(destination === PkiSync.WindowsCertificateStore && {
        allowPrivateKeyExport: false
      }),
      ...(destination === PkiSync.KempLoadMaster && {
        caCertificateNameSchema: KEMP_DEFAULT_CA_NAME_SCHEMA
      }),
      ...((destination === PkiSync.Chef || destination === PkiSync.AwsSecretsManager) && {
        fieldMappings: {
          certificate: "certificate",
          privateKey: "private_key",
          certificateChain: "certificate_chain",
          caCertificate: "ca_certificate"
        }
      }),
      ...(destination === PkiSync.AwsSecretsManager && {
        preserveSecretOnRenewal: true,
        updateExistingCertificates: true
      })
    }
  }) as Partial<TPkiSyncForm>;

const AutoSyncField = () => (
  <SwitchField
    name="isAutoSyncEnabled"
    label="Auto-sync on change"
    description="Sync automatically when the certificates this sync holds change. Turn off to sync only manually."
  />
);

const CreateSyncForm = ({
  destination,
  initialData,
  pickerStep,
  onPickAnother,
  onClose
}: {
  destination: PkiSync;
  initialData?: Partial<TPkiSyncForm>;
  pickerStep: boolean;
  onPickAnother: () => void;
  onClose: () => void;
}) => {
  const { projectId, applicationId } = usePkiSyncScope();
  const adapter = useV4Adapter("pkiSyncs");
  const create = adapter.useCreateSync();
  const { syncOption } = usePkiSyncOption(destination);
  const canSetPostSyncCommand = useCanSetPostSyncCommand(applicationId);
  const canSetHealthCheckCommand = useCanSetHealthCheckCommand(applicationId);
  const destinationName = destinationNameOf(destination);
  const [initial] = useState(() => {
    const defaults = pkiSyncDefaults(destination, syncOption);
    return {
      ...defaults,
      ...initialData,
      destinationConfig: { ...defaults.destinationConfig, ...initialData?.destinationConfig }
    } as TPkiSyncForm;
  });
  const { draft, values, setErrors } = usePkiSyncDraftState(() => initial);
  const isDirty = JSON.stringify(values) !== JSON.stringify(initial);
  const connection = values.connection as { id?: string; app?: AppConnection } | undefined;
  const canRemoveCertificates = (values.syncOptions as { canRemoveCertificates?: boolean })
    ?.canRemoveCertificates;
  const detectsPaloAlto = isPaloAltoNetworksPkiSync(destination) && Boolean(connection?.id);
  const { data: paloAltoDevice, isPending: paloAltoPending } = adapter.usePaloAltoTemplates(
    connection?.id ?? "",
    { enabled: detectsPaloAlto }
  );
  const [step, setStep] = useState(pickerStep ? 1 : 0);
  const [acknowledged, setAcknowledged] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const completed = useRef(false);
  const offset = pickerStep ? 1 : 0;

  const formSteps = pkiSyncSteps({
    destination,
    canRunHostCommands:
      (Boolean(syncOption?.canRunHealthCheckCommand) && canSetHealthCheckCommand) ||
      (Boolean(syncOption?.canRunPostSyncCommand) && canSetPostSyncCommand),
    needsTargetHost: connection?.app === AppConnection.LDAP
  });

  // An error belongs to the steps whose field names it most closely, so the Sync options step, which covers all of
  // syncOptions, doesn't stop on an error in a field another step shows, such as an IIS binding.
  const ownersOf = (path: string) => {
    const lengths = formSteps.map((entry) =>
      Math.max(
        -1,
        ...entry.fields
          .filter((field) => path === field || path.startsWith(`${field}.`))
          .map((field) => field.length)
      )
    );
    const closest = Math.max(...lengths);
    return closest < 0
      ? []
      : lengths.flatMap((length, index) => (length === closest ? [index] : []));
  };

  const stepErrors = (index: number): PkiSyncErrors => {
    const current = formSteps[index];
    const errors = Object.fromEntries(
      Object.entries(schemaErrors(PkiSyncFormSchema, values, current.fields)).filter(([path]) =>
        ownersOf(path).includes(index)
      )
    );
    if (hasErrors(errors)) return errors;
    const { destinationConfig } = values as { destinationConfig?: { host?: string } };
    if (current.key === "targetHost" && !destinationConfig?.host)
      return {
        "destinationConfig.host": "A target host is required when using an LDAP connection"
      };
    if (
      current.key === "destination" &&
      isPaloAltoNetworksPkiSync(destination) &&
      isPaloAltoNetworksTemplateMissing(paloAltoDevice?.isPanorama, values.destinationConfig)
    )
      return { "destinationConfig.template": PALO_ALTO_NETWORKS_TEMPLATE_REQUIRED_MESSAGE };
    if (current.key === "options")
      return Object.fromEntries(
        getKeystoreFieldIssues(values, { requirePassword: true }).map(({ path, message }) => [
          path.join("."),
          message
        ])
      );
    return {};
  };

  const validateStep = (index: number) => {
    const errors = stepErrors(index);
    setErrors(errors);
    return !hasErrors(errors);
  };

  const body = (key: string) => {
    switch (key) {
      case "destination":
        return <PkiSyncDestinationFields />;
      case "targetHost":
        return <PkiSyncTargetHostField applicationId={applicationId} />;
      case "options":
        return (
          <Stack gap={16}>
            <PkiSyncOptionsFields destination={destination} />
            <AutoSyncField />
          </Stack>
        );
      case "iisBindings":
        return <PkiSyncIisBindingsFields />;
      case "mappings":
        return <PkiSyncFieldMappingsFields destination={destination} />;
      case "hostCommands":
        return (
          <Stack gap={32}>
            <PkiSyncHealthCheckCommandFields
              destination={destination}
              applicationId={applicationId}
              canEditCommand={canSetHealthCheckCommand}
            />
            <PkiSyncPostSyncCommandFields
              destination={destination}
              canEditCommand={canSetPostSyncCommand}
            />
          </Stack>
        );
      case "details":
        return <PkiSyncDetailsFields />;
      case "certificates":
        return <PkiSyncCertificatesFields applicationId={applicationId} />;
      default:
        return (
          <Stack gap={16}>
            <PkiSyncReviewFields applicationId={applicationId} />
            <Alert tone="warn" title="Infisical is the source of truth for this destination">
              <Stack gap={8}>
                <span>
                  Certificates in {destinationName} are overwritten, and direct edits there may be
                  overwritten by future syncs.
                </span>
                {syncOption?.canRemoveCertificates && canRemoveCertificates && (
                  <span>
                    Certificates that leave this sync are deleted from {destinationName}, whether
                    they stopped being active, were deleted, or stopped matching the filters.
                  </span>
                )}
              </Stack>
            </Alert>
            <Checkbox
              label="I understand"
              checked={acknowledged}
              onCheckedChange={(checked) => setAcknowledged(checked === true)}
            />
          </Stack>
        );
    }
  };

  const steps: MultiStepStep[] = [
    ...(pickerStep
      ? [
          {
            title: "Service",
            summary: destinationName,
            render: () => <PkiSyncDestinationPicker onSelect={() => setStep(1)} />
          }
        ]
      : []),
    ...formSteps.map((entry, index) => ({
      title: entry.title,
      aside: stepAside(...entry.about),
      content: body(entry.key),
      validate: entry.key === "review" ? undefined : () => validateStep(index),
      disabledReason:
        (entry.key === "destination" && detectsPaloAlto && paloAltoPending
          ? "Checking the Palo Alto Networks device"
          : undefined) ||
        (entry.key === "review" && !acknowledged
          ? "Confirm that Infisical overwrites certificates in the destination"
          : undefined)
    }))
  ];

  const close = () => {
    completed.current = false;
    onClose();
  };

  const stepClose = useMultiStepClose();

  return (
    <PkiSyncDraftProvider draft={draft}>
      <MultiStep
        onCancel={stepClose.onCancel}
        variant="sheet"
        completeVariant="accent"
        layout="aside"
        title={
          <ProviderLabel kind="pki-sync" value={destination}>
            {destinationName} certificate sync
          </ProviderLabel>
        }
        badges={
          <DocumentationLink
            href={pkiSyncDocsHref(destination)}
            subject={`${destinationName} certificate syncs`}
          />
        }
        open
        step={step}
        onStepChange={stepClose.step((next) => {
          if (pickerStep && next === 0) {
            if (isDirty) {
              setDiscarding(true);
              return;
            }
            onPickAnother();
            return;
          }
          setStep(next);
        })}
        onOpenChange={stepClose.open((next) => {
          if (next) return;
          if (completed.current || !isDirty) {
            close();
            return;
          }
          setDiscarding(true);
        })}
        completeLabel="Create sync"
        onComplete={async () => {
          const errors = schemaErrors(PkiSyncFormSchema, values);
          if (hasErrors(errors)) {
            setErrors(errors);
            const owners = Object.keys(errors).flatMap(ownersOf);
            if (owners.length) setStep(Math.min(...owners) + offset);
            throw new Error("Some settings are invalid. Fix them and try again.");
          }
          const {
            connection: picked,
            destinationConfig,
            ...data
          } = PkiSyncFormSchema.parse(values);
          const created: TPkiSync = await create
            .mutateAsync({
              ...removeUnusedKeystoreOptions(data),
              connectionId: picked.id,
              projectId,
              applicationId,
              destinationConfig
            } as Parameters<typeof create.mutateAsync>[0])
            .catch(readableFailure(`Couldn't create the ${destinationName} sync`));
          saved(`${created.name} created`);
          completed.current = true;
        }}
        steps={steps}
      />
      <DiscardChangesAlertDialog
        open={discarding}
        onOpenChange={setDiscarding}
        title="Discard sync setup?"
        description="Your progress configuring this sync will be lost."
        onDiscard={() => {
          setDiscarding(false);
          if (step === 0 && pickerStep) onPickAnother();
          else close();
        }}
      />
    </PkiSyncDraftProvider>
  );
};

export const CreatePkiSyncSheet = ({
  open,
  onOpenChange,
  destination: preset,
  initialData
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  destination?: PkiSync;
  initialData?: Partial<TPkiSyncForm>;
}) => {
  const [picked, setPicked] = useState<PkiSync>();
  const [round, setRound] = useState(0);
  const syncPlan = planGate(useV4Adapter("pkiPolicies").useSubscription(useOrgId()), "pkiSyncs");
  const { openUpgradeGate, upgradeGate } = useUpgradeGate();
  const destination = preset ?? picked;

  const close = () => {
    setPicked(undefined);
    setRound((current) => current + 1);
    onOpenChange(false);
  };

  if (!open) return upgradeGate;

  if (!destination)
    return (
      <>
        <MultiStep
          variant="sheet"
          layout="aside"
          title="Add certificate sync"
          open
          onOpenChange={(next) => !next && close()}
          completeLabel="Continue"
          steps={[
            {
              title: "Service",
              disabledReason: "Choose a service",
              render: () =>
                syncPlan.isLoading ? (
                  <Loader label={PLAN_LOADING_REASON} />
                ) : (
                  <PkiSyncDestinationPicker
                    onSelect={(next) => {
                      if (syncPlan.isMissing) {
                        openUpgradeGate({
                          intent: CertificateSyncsUpgradeIntent,
                          paywallKey: "pki.sync-provider"
                        });
                        return;
                      }
                      setPicked(next);
                    }}
                  />
                )
            }
          ]}
        />
        {upgradeGate}
      </>
    );

  return (
    <>
      <CreateSyncForm
        key={`${destination}-${round}`}
        destination={destination}
        initialData={destination === preset ? initialData : undefined}
        pickerStep={!preset}
        onPickAnother={() => setPicked(undefined)}
        onClose={close}
      />
      {upgradeGate}
    </>
  );
};
