import { ReactNode } from "react";
import { Control, Controller, useWatch } from "react-hook-form";

import {
  PostQuantumCertificatesUpgradeIntent,
  useUpgradeGate
} from "@app/components/license/UpgradeGate";
import {
  Badge,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import { useServerConfig, useSubscription } from "@app/context";
import {
  getCaKeyIncompatibilityReason,
  getRequiredKeyUsageIncompatibilityReason,
  getSignatureIncompatibilityReason,
  FIPS_UNAVAILABLE_ALGORITHM_REASON,
  isAlgorithmUnavailableInFips,
  isPqcAlgorithm
} from "@app/hooks/api/certificates/constants";

type AlgorithmOption = {
  value: string;
  label: string;
};

const NONE_VALUE = "__none__";

type AlgorithmOptionsProps = {
  options: AlgorithmOption[];
  nonePlaceholder?: string;
  caKeyAlgorithm?: string | null;
  isExternalCa?: boolean;
  getIncompatibilityReason: (
    algorithm: string,
    caKeyAlgorithm?: string | null,
    isExternalCa?: boolean
  ) => string | undefined;
};

const AlgorithmOptions = ({
  options,
  nonePlaceholder,
  caKeyAlgorithm,
  isExternalCa,
  getIncompatibilityReason
}: AlgorithmOptionsProps) => {
  const { subscription } = useSubscription();
  const { config } = useServerConfig();

  return (
    <>
      {nonePlaceholder && <SelectItem value={NONE_VALUE}>{nonePlaceholder}</SelectItem>}
      {options.map((algorithm) => {
        const isGated = isPqcAlgorithm(algorithm.value) && !subscription?.pkiPqc;
        const fipsReason = isAlgorithmUnavailableInFips(algorithm.value, config.fipsEnabled)
          ? FIPS_UNAVAILABLE_ALGORITHM_REASON
          : undefined;
        const incompatibilityReason = isGated
          ? fipsReason
          : (fipsReason ?? getIncompatibilityReason(algorithm.value, caKeyAlgorithm, isExternalCa));

        const item = (
          <SelectItem
            key={algorithm.value}
            value={algorithm.value}
            disabled={Boolean(incompatibilityReason)}
          >
            <span className="flex items-center gap-2">
              {algorithm.label}
              {isGated && <Badge variant="info">Enterprise</Badge>}
            </span>
          </SelectItem>
        );

        if (!incompatibilityReason) return item;

        return (
          <Tooltip key={algorithm.value}>
            <TooltipTrigger asChild>
              {/* The disabled item drops pointer events, so the wrapper carries the hover. */}
              {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex */}
              <span tabIndex={0} className="block">
                {item}
              </span>
            </TooltipTrigger>
            <TooltipContent side="right" className="max-w-64">
              {incompatibilityReason}
            </TooltipContent>
          </Tooltip>
        );
      })}
    </>
  );
};

type AlgorithmSelectProps = {
  control: Control<any>;
  name: string;
  label: string;
  options: AlgorithmOption[];
  error?: string;
  shouldUnregister?: boolean;
  isRequired: boolean;
  nonePlaceholder?: string;
  selectPlaceholder: string;
  children: ReactNode;
  disabledReason?: string;
};

const AlgorithmSelect = ({
  control,
  name,
  label,
  options,
  error,
  shouldUnregister,
  isRequired,
  nonePlaceholder,
  selectPlaceholder,
  children,
  disabledReason
}: AlgorithmSelectProps) => {
  const { subscription } = useSubscription();
  const { openUpgradeGate, upgradeGate } = useUpgradeGate();

  return (
    <Controller
      control={control}
      name={name}
      shouldUnregister={shouldUnregister}
      render={({ field: { onChange, value } }) => (
        <Field>
          <FieldLabel>
            {label} {isRequired && <span className="text-danger">*</span>}
          </FieldLabel>
          <Select
            value={value ?? (nonePlaceholder ? NONE_VALUE : "")}
            onValueChange={(nextValue) => {
              const normalizedValue = nextValue === NONE_VALUE ? null : nextValue;
              if (normalizedValue && isPqcAlgorithm(normalizedValue) && !subscription.pkiPqc) {
                openUpgradeGate({
                  intent: PostQuantumCertificatesUpgradeIntent,
                  paywallKey: "cert-manager.certificate-algorithm"
                });
                return;
              }
              onChange(normalizedValue);
            }}
            disabled={Boolean(disabledReason)}
          >
            <SelectTrigger className="w-full" isError={Boolean(error)}>
              {value ? (
                <SelectValue />
              ) : (
                <span className="text-muted">
                  {options.length > 0 ? selectPlaceholder : "No algorithms available"}
                </span>
              )}
            </SelectTrigger>
            <SelectContent position="popper">{children}</SelectContent>
          </Select>
          {disabledReason && <FieldDescription>{disabledReason}</FieldDescription>}
          <FieldError>{error}</FieldError>
          {upgradeGate}
        </Field>
      )}
    />
  );
};

type AlgorithmSelectorsProps = {
  control: Control<any>;
  availableSignatureAlgorithms: AlgorithmOption[];
  availableKeyAlgorithms: AlgorithmOption[];
  signatureError?: string;
  keyError?: string;
  shouldUnregister?: boolean;
  signatureFieldName?: string;
  keyFieldName?: string;
  isRequired?: boolean;
  nonePlaceholder?: string;
  hideSignatureAlgorithm?: boolean;
  keyAlgorithmDisabledReason?: string;
  keyAlgorithmRequired?: boolean;
  keyAlgorithmPlaceholder?: string;
  caKeyAlgorithm?: string | null;
  isExternalCa?: boolean;
  requiredKeyUsages?: string[];
};

export const AlgorithmSelectors = ({
  control,
  availableSignatureAlgorithms,
  availableKeyAlgorithms,
  signatureError,
  keyError,
  shouldUnregister,
  signatureFieldName = "signatureAlgorithm",
  keyFieldName = "keyAlgorithm",
  isRequired = true,
  nonePlaceholder,
  hideSignatureAlgorithm = false,
  keyAlgorithmDisabledReason,
  keyAlgorithmRequired = isRequired,
  keyAlgorithmPlaceholder = "Select key algorithm",
  caKeyAlgorithm,
  isExternalCa,
  requiredKeyUsages
}: AlgorithmSelectorsProps) => {
  const selectedKeyAlgorithm = useWatch({ control, name: keyFieldName }) as
    | string
    | null
    | undefined;

  return (
    <div className={hideSignatureAlgorithm ? "grid grid-cols-1 gap-4" : "grid grid-cols-2 gap-4"}>
      {!hideSignatureAlgorithm && (
        <AlgorithmSelect
          control={control}
          name={signatureFieldName}
          label="Signature Algorithm"
          options={availableSignatureAlgorithms}
          error={signatureError}
          shouldUnregister={shouldUnregister}
          isRequired={isRequired}
          nonePlaceholder={nonePlaceholder}
          selectPlaceholder="Select signature algorithm"
        >
          <AlgorithmOptions
            options={availableSignatureAlgorithms}
            nonePlaceholder={nonePlaceholder}
            caKeyAlgorithm={caKeyAlgorithm}
            getIncompatibilityReason={(algorithm, signingCaKeyAlgorithm) =>
              getSignatureIncompatibilityReason(
                algorithm,
                signingCaKeyAlgorithm,
                selectedKeyAlgorithm
              )
            }
          />
        </AlgorithmSelect>
      )}

      <AlgorithmSelect
        control={control}
        name={keyFieldName}
        label="Key Algorithm"
        options={availableKeyAlgorithms}
        error={keyError}
        shouldUnregister={shouldUnregister}
        isRequired={keyAlgorithmRequired}
        nonePlaceholder={nonePlaceholder}
        selectPlaceholder={keyAlgorithmPlaceholder}
        disabledReason={keyAlgorithmDisabledReason}
      >
        <AlgorithmOptions
          options={availableKeyAlgorithms}
          nonePlaceholder={nonePlaceholder}
          caKeyAlgorithm={caKeyAlgorithm}
          isExternalCa={isExternalCa}
          getIncompatibilityReason={(keyAlgorithm, keyCaAlgorithm, isKeyCaExternal) =>
            getRequiredKeyUsageIncompatibilityReason(keyAlgorithm, requiredKeyUsages) ??
            getCaKeyIncompatibilityReason(keyAlgorithm, keyCaAlgorithm, isKeyCaExternal)
          }
        />
      </AlgorithmSelect>
    </div>
  );
};
