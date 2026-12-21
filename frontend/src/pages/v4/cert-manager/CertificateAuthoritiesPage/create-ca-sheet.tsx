import { useRef, useState } from "react";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Combobox } from "@infisical/cipher/ui/combobox";
import { DatePicker } from "@infisical/cipher/ui/date-picker";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { MultiStep } from "@infisical/cipher/ui/multi-step";
import { Select } from "@infisical/cipher/ui/select";
import { Switch } from "@infisical/cipher/ui/switch";
import { addDays, format, parseISO } from "date-fns";

import { PostQuantumCertificatesUpgradeIntent } from "@app/components/license/UpgradeGate/upgrade-intents";
import {
  ProjectPermissionHsmConnectorActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { InternalCaType } from "@app/hooks/api/ca/enums";
import {
  CA_KEY_TYPE_DESCRIPTIONS,
  CA_KEY_TYPE_LABELS,
  CaKeyType,
  getCaKeyAlgorithmOptions,
  getCaKeyType,
  getPreferredCaKeyAlgorithm,
  isKeyAlgorithmSupportedByKeySource
} from "@app/hooks/api/ca/keyAlgorithms";
import type {
  TCreateCertificateAuthorityDTO,
  TUnifiedCertificateAuthority
} from "@app/hooks/api/ca/types";
import {
  certKeyAlgorithms,
  FIPS_UNAVAILABLE_ALGORITHM_REASON,
  isAlgorithmUnavailableInFips,
  isPqcAlgorithm
} from "@app/hooks/api/certificates/constants";
import { CertKeyAlgorithm } from "@app/hooks/api/certificates/enums";
import { CertKeySource } from "@app/hooks/api/signers/types";

import { duplicateNameMessage, readableFailure, saved } from "../../access/toast";
import { useConnectionCreateAction } from "../../components/connection-create-action";
import { providerMedia } from "../../components/provider-label";
import { RegionCombobox } from "../../components/region-combobox";
import { useMultiStepClose } from "../../components/use-multi-step-close";
import { useV4Adapter } from "../../data/adapters";
import type { CaPlan } from "../../data/certificate-authorities/contract";
import { planGate } from "../../license/plan-gate";
import { useUpgradeGate } from "../../license/useUpgradeGate";
import { hsmKeySourceReason, keySourceOptions } from "../components/key-source";
import { stepAside } from "../components/step-aside";
import { AddHsmConnectorSheet } from "../SettingsPage/hsm-connector-wizard";
import {
  type CaDraft,
  initialDraft,
  KEY_SOURCE_DESCRIPTIONS,
  PATH_LENGTHS,
  SUBJECT_FIELDS,
  toCreateCaDto,
  validateBasics,
  validateDistribution,
  validateKey,
  validateSubject
} from "./create-ca";
import { type FieldErrors, hasErrors } from "./crl";
import { CrlUrlsField, CrlValidityField } from "./crl-fields";
import { CA_DELETE_PROTECTION_DESCRIPTION, useCaScope } from "./scope";

type StepProps = {
  draft: CaDraft;
  errors: FieldErrors;
  set: <K extends keyof CaDraft>(key: K, value: CaDraft[K]) => void;
  patch: (next: Partial<CaDraft>) => void;
};

const BasicsStep = ({ draft, errors, set }: StepProps) => (
  <Stack gap={16}>
    <Field
      label="Name"
      name="name"
      description="A unique slug used to reference this CA."
      error={errors.name}
      wide
    >
      <Input
        value={draft.name}
        invalid={Boolean(errors.name)}
        placeholder="my-internal-ca"
        autoComplete="off"
        onChange={(event) => set("name", event.target.value)}
      />
    </Field>
    <Field
      label="CA type"
      description={
        draft.type === InternalCaType.ROOT
          ? "Self-signed and active immediately."
          : "Created pending a certificate. Generate its CSR and have a parent CA sign it."
      }
      wide
    >
      <Select
        aria-label="CA type"
        value={draft.type}
        options={[
          { value: InternalCaType.ROOT, label: "Root" },
          { value: InternalCaType.INTERMEDIATE, label: "Intermediate" }
        ]}
        onValueChange={(next) => set("type", next as InternalCaType)}
      />
    </Field>
    <Switch
      layout="row"
      label="Delete protection"
      description={CA_DELETE_PROTECTION_DESCRIPTION}
      checked={draft.hasDeleteProtection}
      onCheckedChange={(checked) => set("hasDeleteProtection", checked)}
    />
  </Stack>
);

const SubjectStep = ({ draft, errors, patch }: StepProps) => (
  <Stack gap={16}>
    {SUBJECT_FIELDS.map(({ key, label, placeholder }) => {
      const error = key === "commonName" ? errors.commonName : undefined;
      return (
        <Field key={key} label={label} error={error} wide>
          <Input
            value={draft[key]}
            placeholder={placeholder}
            invalid={Boolean(error)}
            onChange={(event) => patch({ [key]: event.target.value })}
          />
        </Field>
      );
    })}
  </Stack>
);

const KeySourceField = ({
  draft,
  patch,
  orgId,
  fipsEnabled
}: StepProps & { orgId: string; fipsEnabled?: boolean }) => {
  const { permission } = useCaScope();
  const planQuery = useV4Adapter("certificateAuthorities").useCaPlan(orgId);
  const canAttach = permission.can(
    ProjectPermissionHsmConnectorActions.Attach,
    ProjectPermissionSub.HsmConnectors
  );
  const hsmReason = hsmKeySourceReason(planGate(planQuery, "hsm"), canAttach);
  return (
    <Field label="Key source" description={KEY_SOURCE_DESCRIPTIONS[draft.keySource]} wide>
      <Select
        aria-label="Key source"
        value={draft.keySource}
        options={keySourceOptions({
          hsmReason,
          awsKms: planGate(planQuery, "pkiAwsKmsSigning")
        })}
        onValueChange={(next) => {
          const source = next as CertKeySource;
          const keyType = getCaKeyType(draft.keyAlgorithm);
          patch({
            keySource: source,
            keyAlgorithm: isKeyAlgorithmSupportedByKeySource(source, draft.keyAlgorithm)
              ? draft.keyAlgorithm
              : getPreferredCaKeyAlgorithm(source, keyType, fipsEnabled)
          });
        }}
      />
    </Field>
  );
};

const HsmConnectorField = ({
  draft,
  errors,
  set,
  orgId,
  plan
}: StepProps & { orgId: string; plan?: CaPlan }) => {
  const { permission } = useCaScope();
  const { data: connectors = [], isPending } = useV4Adapter(
    "certificateAuthorities"
  ).useHsmConnectors({ enabled: Boolean(plan?.hsm) });
  const { data: hsmPlan } = useV4Adapter("certManagerSettings").useHsmPlan(orgId);
  const [adding, setAdding] = useState(false);
  const canAdd =
    Boolean(plan?.hsm && hsmPlan) &&
    permission.can(
      ProjectPermissionHsmConnectorActions.Attach,
      ProjectPermissionSub.HsmConnectors
    ) &&
    permission.can(ProjectPermissionHsmConnectorActions.Create, ProjectPermissionSub.HsmConnectors);
  return (
    <Field
      label="HSM connector"
      description="The HSM where Infisical generates the CA signing key."
      error={errors.hsmConnectorId}
      wide
    >
      <Combobox
        label="HSM connector"
        value={draft.hsmConnectorId}
        loading={isPending}
        invalid={Boolean(errors.hsmConnectorId)}
        placeholder="Select an HSM connector"
        emptyText="No HSM connectors yet. Add one in Certificate Management settings."
        options={connectors.map((connector) => ({
          value: connector.id,
          label: connector.name,
          description: connector.slotLabel
        }))}
        onValueChange={(next) => set("hsmConnectorId", next)}
      />
      {canAdd && (
        <div>
          <Button variant="link" icon="plus" onClick={() => setAdding(true)}>
            Add HSM connector
          </Button>
        </div>
      )}
      {hsmPlan && (
        <AddHsmConnectorSheet orgId={orgId} plan={hsmPlan} open={adding} onOpenChange={setAdding} />
      )}
    </Field>
  );
};

const AwsKeyFields = ({ draft, errors, set, projectId }: StepProps & { projectId: string }) => {
  const { data: connections = [], isPending } = useV4Adapter(
    "certificateAuthorities"
  ).useAvailableConnections(AppConnection.AWS, projectId);
  const create = useConnectionCreateAction(projectId, {
    app: AppConnection.AWS,
    onCreated: (connection) => set("appConnectionId", connection.id)
  });
  const options = [
    ...connections,
    ...create.created.filter((entry) => !connections.some(({ id }) => id === entry.id))
  ].map((connection) => ({
    value: connection.id,
    label: connection.name,
    media: providerMedia("app-connection", AppConnection.AWS)
  }));
  return (
    <>
      <Field
        label="AWS connection"
        description="Infisical uses it to create the key and send signing requests."
        error={errors.appConnectionId}
        wide
      >
        <Combobox
          label="AWS connection"
          value={draft.appConnectionId}
          loading={isPending}
          invalid={Boolean(errors.appConnectionId)}
          placeholder="Select an AWS connection"
          emptyText="No AWS connections yet."
          options={options}
          footer={create.footer}
          onValueChange={(next) => set("appConnectionId", next)}
        />
      </Field>
      {create.sheet}
      <Field
        label="Region"
        description="The AWS region where the CA signing key is created."
        error={errors.region}
        wide
      >
        <RegionCombobox
          label="Region"
          value={draft.region}
          invalid={Boolean(errors.region)}
          placeholder="Select a region"
          onValueChange={(next) => set("region", next)}
        />
      </Field>
    </>
  );
};

const KeyTypeField = ({
  draft,
  set,
  orgId,
  fipsEnabled
}: StepProps & { orgId: string; fipsEnabled?: boolean }) => {
  const { openUpgradeGate, upgradeGate } = useUpgradeGate();
  const keyType = getCaKeyType(draft.keyAlgorithm);
  const pqc = planGate(useV4Adapter("certificateAuthorities").useCaPlan(orgId), "pkiPqc");
  return (
    <Field label="Key type" description={CA_KEY_TYPE_DESCRIPTIONS[keyType]} wide>
      <Select
        aria-label="Key type"
        value={keyType}
        options={Object.values(CaKeyType).map((type) => ({
          value: type,
          label: CA_KEY_TYPE_LABELS[type],
          disabled: type !== CaKeyType.Classical && pqc.isLoading,
          description: type !== CaKeyType.Classical ? pqc.disabledReason : undefined,
          meta: type !== CaKeyType.Classical && pqc.isMissing ? "Enterprise plan" : undefined
        }))}
        onValueChange={(next) => {
          const nextKeyType = next as CaKeyType;
          if (nextKeyType !== CaKeyType.Classical && pqc.isMissing) {
            openUpgradeGate({
              intent: PostQuantumCertificatesUpgradeIntent,
              paywallKey: "cert-manager.ca-key-algorithm"
            });
            return;
          }
          set(
            "keyAlgorithm",
            getPreferredCaKeyAlgorithm(draft.keySource, nextKeyType, fipsEnabled)
          );
        }}
      />
      {upgradeGate}
    </Field>
  );
};

const KeyAlgorithmField = ({
  draft,
  errors,
  set,
  orgId,
  fipsEnabled
}: StepProps & { orgId: string; fipsEnabled?: boolean }) => {
  const { openUpgradeGate, upgradeGate } = useUpgradeGate();
  const pqc = planGate(useV4Adapter("certificateAuthorities").useCaPlan(orgId), "pkiPqc");
  const keyType = getCaKeyType(draft.keyAlgorithm);
  return (
    <Field label="Key algorithm" error={errors.keyAlgorithm} wide>
      <Combobox
        label="Key algorithm"
        value={draft.keyAlgorithm}
        invalid={Boolean(errors.keyAlgorithm)}
        options={getCaKeyAlgorithmOptions(draft.keySource, keyType).map(({ label, value }) => {
          const fipsUnavailable = isAlgorithmUnavailableInFips(value, fipsEnabled);
          let meta: string | undefined;
          if (fipsUnavailable) meta = "Not available in FIPS mode";
          else if (isPqcAlgorithm(value) && pqc.isMissing) meta = "Enterprise plan";
          return {
            value,
            label,
            disabledReason: fipsUnavailable
              ? FIPS_UNAVAILABLE_ALGORITHM_REASON
              : (isPqcAlgorithm(value) && pqc.disabledReason) || undefined,
            meta
          };
        })}
        onValueChange={(next) => {
          if (isPqcAlgorithm(next) && pqc.isMissing) {
            openUpgradeGate({
              intent: PostQuantumCertificatesUpgradeIntent,
              paywallKey: "cert-manager.ca-key-algorithm"
            });
            return;
          }
          set("keyAlgorithm", next as CertKeyAlgorithm);
        }}
      />
      {upgradeGate}
    </Field>
  );
};

const RootValidityFields = ({ draft, errors, set }: StepProps) => (
  <>
    <Field
      label="Valid until"
      description="When the self-signed root CA certificate expires."
      error={errors.notAfter}
      wide
    >
      <DatePicker
        width="sm"
        value={draft.notAfter ? parseISO(draft.notAfter) : undefined}
        disabled={{ before: addDays(new Date(), 1) }}
        onValueChange={(date) => set("notAfter", date ? format(date, "yyyy-MM-dd") : "")}
      />
    </Field>
    <Field
      label="Path length"
      description="How many intermediate CAs may follow this CA in the chain. -1 means no limit."
      wide
    >
      <Select
        aria-label="Path length"
        width="xs"
        value={draft.maxPathLength}
        options={PATH_LENGTHS}
        onValueChange={(next) => set("maxPathLength", next)}
      />
    </Field>
  </>
);

const KeyStep = (
  props: StepProps & { orgId: string; projectId: string; plan?: CaPlan; fipsEnabled?: boolean }
) => {
  const { draft } = props;
  return (
    <Stack gap={16}>
      <KeySourceField {...props} />
      {draft.keySource === CertKeySource.Hsm && <HsmConnectorField {...props} />}
      {draft.keySource === CertKeySource.AwsKms && <AwsKeyFields {...props} />}
      <KeyTypeField {...props} />
      <KeyAlgorithmField {...props} />
      {draft.type === InternalCaType.ROOT && <RootValidityFields {...props} />}
    </Stack>
  );
};

const OcspLabel = ({ locked }: { locked: boolean }) => (
  <Inline gap={8} align="center">
    Enable OCSP
    {locked && (
      <Badge size="sm" tone="info">
        Enterprise
      </Badge>
    )}
  </Inline>
);

const DistributionStep = ({ draft, errors, set, patch, plan }: StepProps & { plan?: CaPlan }) => (
  <Stack gap={16}>
    <Switch
      layout="row"
      label={<OcspLabel locked={!plan?.pkiOcsp} />}
      description="Issued certificates carry an OCSP responder URL that answers revocation checks for them."
      checked={draft.isOcspEnabled}
      disabledReason={plan?.pkiOcsp ? undefined : "OCSP is on the Enterprise plan"}
      onCheckedChange={(checked) => set("isOcspEnabled", checked)}
    />
    <Switch
      layout="row"
      label="Disable managed CRL URL"
      description="Leave the Infisical-managed CRL endpoint out of issued certificates, so only the custom URLs below are included."
      checked={draft.disableManagedCrlDistributionPointUrl}
      onCheckedChange={(checked) => set("disableManagedCrlDistributionPointUrl", checked)}
    />
    <CrlUrlsField
      urls={draft.crlDistributionPointUrls}
      errors={errors}
      locked={!plan?.caCrl}
      onChange={(urls) => patch({ crlDistributionPointUrls: urls })}
    />
    <CrlValidityField
      value={draft.crlValidityDays}
      error={errors.crlValidityDays}
      locked={!plan?.caCrl}
      onChange={(value) => set("crlValidityDays", value)}
    />
  </Stack>
);

const useCreateCaDraft = (plan?: CaPlan) => {
  const [draft, setDraft] = useState<CaDraft>(() => initialDraft(plan));
  const [errors, setErrors] = useState<FieldErrors>({});
  const patch = (next: Partial<CaDraft>) => {
    setDraft((current) => ({ ...current, ...next }));
    setErrors({});
  };
  const set = <K extends keyof CaDraft>(key: K, value: CaDraft[K]) =>
    patch({ [key]: value } as Partial<CaDraft>);
  const check = (validate: (draft: CaDraft) => FieldErrors) => {
    const next = validate(draft);
    setErrors(next);
    return !hasErrors(next);
  };
  const reset = () => {
    setDraft(initialDraft(plan));
    setErrors({});
  };
  const changed = JSON.stringify(draft) !== JSON.stringify(initialDraft(plan));
  return { stepProps: { draft, errors, set, patch }, check, reset, changed };
};

export const CreateCaSheet = ({
  orgId,
  projectId,
  open,
  onOpenChange,
  onCreated
}: {
  orgId: string;
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated?: (ca: TUnifiedCertificateAuthority) => void;
}) => {
  const adapter = useV4Adapter("certificateAuthorities");
  const { data: serverConfig } = useV4Adapter("admin").useServerConfig();
  const fipsEnabled = serverConfig?.fipsEnabled;
  const { data: plan } = adapter.useCaPlan(orgId);
  const create = adapter.useCreateCa();
  const { stepProps, check, reset, changed } = useCreateCaDraft(plan);
  const { draft } = stepProps;
  const [step, setStep] = useState(0);
  const [discarding, setDiscarding] = useState(false);
  const completed = useRef(false);

  const close = () => {
    reset();
    setStep(0);
    onOpenChange(false);
  };

  const requestClose = () => {
    if (completed.current) {
      completed.current = false;
      return;
    }
    if (step > 0 || changed) setDiscarding(true);
    else close();
  };

  const submit = async () => {
    let created: TUnifiedCertificateAuthority;
    try {
      created = await create.mutateAsync(toCreateCaDto(draft) as TCreateCertificateAuthorityDTO);
    } catch (error) {
      const duplicate = duplicateNameMessage(error, draft.name.trim());
      if (duplicate) return { fields: { name: duplicate }, step: 0 };
      return readableFailure("Could not create the CA.")(error);
    }
    saved(`CA ${draft.name} created`);
    completed.current = true;
    close();
    onCreated?.(created);
    return true;
  };

  const stepClose = useMultiStepClose();

  return (
    <>
      <MultiStep
        onCancel={stepClose.onCancel}
        variant="sheet"
        completeVariant="accent"
        layout="aside"
        title="Create internal CA"
        open={open}
        step={step}
        onStepChange={stepClose.step(setStep)}
        onOpenChange={stepClose.open((next) => (next ? onOpenChange(true) : requestClose()))}
        completeLabel="Create CA"
        onComplete={submit}
        steps={[
          {
            title: "Basics",
            summary: draft.name || undefined,
            validate: () => check(validateBasics),
            content: <BasicsStep {...stepProps} />
          },
          {
            title: "Subject",
            aside: stepAside(
              "These fields form the distinguished name that identifies this CA on every certificate it issues. Set at least one."
            ),
            summary: draft.commonName || draft.organization || undefined,
            validate: () => check(validateSubject),
            content: <SubjectStep {...stepProps} />
          },
          {
            title: "Key and validity",
            summary: certKeyAlgorithms.find(({ value }) => value === draft.keyAlgorithm)?.label,
            aside: stepAside(
              "With an HSM key source, only the ECDSA composite combinations are available.",
              ...(draft.type === InternalCaType.ROOT
                ? [
                    "A root CA is self-signed when it's created, so its validity and path length are set here."
                  ]
                : [])
            ),
            validate: () => check((current) => validateKey(current, fipsEnabled)),
            content: (
              <KeyStep
                {...stepProps}
                orgId={orgId}
                projectId={projectId}
                plan={plan}
                fipsEnabled={fipsEnabled}
              />
            )
          },
          {
            title: "Distribution",
            aside: stepAside(
              "Certificates from this CA carry revocation endpoints that clients use to check their status. OCSP answers for one certificate at a time, and a CRL lists every certificate the CA has revoked."
            ),
            validate: () => check(validateDistribution),
            content: <DistributionStep {...stepProps} plan={plan} />
          }
        ]}
      />
      <DiscardChangesAlertDialog
        open={discarding}
        onOpenChange={setDiscarding}
        onDiscard={() => {
          setDiscarding(false);
          close();
        }}
        description="Your certificate authority setup will be lost."
      />
    </>
  );
};
