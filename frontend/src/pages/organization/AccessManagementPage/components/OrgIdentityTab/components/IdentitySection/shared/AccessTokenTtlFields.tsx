import { Control, ControllerRenderProps, useController } from "react-hook-form";
import { InfoIcon } from "lucide-react";

import {
  Button,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import { describeDurationSeconds } from "@app/helpers/datetime";

import { SECONDS_DURATION_GRID, SecondsDurationInput } from "./SecondsDurationInput";

type Props = {
  control: Control<any>;
  /** Server-enforced upper bound (seconds) used for the "Max" helper and Set to Max. */
  maxAccessTokenTTL: number;
};

type TtlDurationFieldProps = {
  id: string;
  label: string;
  tooltip: string;
  field: ControllerRenderProps<any, string>;
  error?: string;
  maxLabel: string;
  onSetMax: () => void;
};

const TtlDurationField = ({
  id,
  label,
  tooltip,
  field,
  error,
  maxLabel,
  onSetMax
}: TtlDurationFieldProps) => (
  <Field>
    {/* Same columns as the input row, so Set to Max sits above the amount, not the unit. */}
    <div className={SECONDS_DURATION_GRID}>
      <div className="flex items-center justify-between gap-3">
        <FieldLabel htmlFor={id} className="inline-flex items-center gap-1.5">
          {label}
          <Tooltip>
            <TooltipTrigger asChild>
              <InfoIcon className="size-3.5 text-muted" />
            </TooltipTrigger>
            <TooltipContent className="max-w-md">{tooltip}</TooltipContent>
          </Tooltip>
        </FieldLabel>
        <Button
          type="button"
          variant="link"
          size="xs"
          className="underline underline-offset-2"
          onClick={onSetMax}
        >
          Set to Max
        </Button>
      </div>
    </div>
    <SecondsDurationInput
      id={id}
      field={field}
      unitAriaLabel={`${label} unit`}
      min="1"
      placeholder="30"
      isError={Boolean(error)}
    />
    <FieldDescription>Max: {maxLabel}</FieldDescription>
    <FieldError>{error}</FieldError>
  </Field>
);

/**
 * Shared editor for an identity auth method's `accessTokenTTL` and `accessTokenMaxTTL`
 * fields, which every auth method exposes identically. The form keeps both in seconds; the
 * inputs show an amount and a unit. Pair this with `superRefineAccessTokenTtl` in the form
 * schema to enforce TTL <= Max TTL.
 */
export const AccessTokenTtlFields = ({ control, maxAccessTokenTTL }: Props) => {
  const { field: ttlField, fieldState: ttlState } = useController({
    control,
    name: "accessTokenTTL"
  });
  const { field: maxTtlField, fieldState: maxTtlState } = useController({
    control,
    name: "accessTokenMaxTTL"
  });

  const maxLabel = describeDurationSeconds(maxAccessTokenTTL).label;
  const maxSeconds = String(maxAccessTokenTTL);

  return (
    <>
      <TtlDurationField
        id="accessTokenTTL"
        label="Access Token TTL"
        tooltip="The lifetime for an access token. This value will be referenced at renewal time."
        field={ttlField}
        error={ttlState.error?.message}
        maxLabel={maxLabel}
        onSetMax={() => {
          ttlField.onChange(maxSeconds);
          // A TTL above a lower Max TTL is rejected, so raise that too. 0 means no maximum.
          const currentMaxTtl = Number(maxTtlField.value);
          if (currentMaxTtl > 0 && currentMaxTtl < maxAccessTokenTTL) {
            maxTtlField.onChange(maxSeconds);
          }
        }}
      />
      <TtlDurationField
        id="accessTokenMaxTTL"
        label="Access Token Max TTL"
        tooltip="The maximum lifetime for an access token. This value will be referenced at renewal time."
        field={maxTtlField}
        error={maxTtlState.error?.message}
        maxLabel={maxLabel}
        onSetMax={() => maxTtlField.onChange(maxSeconds)}
      />
    </>
  );
};
