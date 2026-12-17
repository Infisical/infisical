import { ComponentType } from "react";
import { Controller, useFormContext, useWatch } from "react-hook-form";

import { Combobox, Field, FieldContent, FieldError, FieldLabel } from "@app/components/v3";
import { HoneyTokenType } from "@app/hooks/api/honeyTokens/enums";
import { ProjectEnv } from "@app/hooks/api/projects/types";

import {
  AwsHoneyTokenConfigurationFields,
  THoneyTokenConfigurationFieldsProps
} from "./AwsHoneyTokenConfigurationFields";
import { OpenAIHoneyTokenConfigurationFields } from "./OpenAIHoneyTokenConfigurationFields";
import { THoneyTokenForm } from "./schemas";

const COMPONENT_MAP: Record<HoneyTokenType, ComponentType<THoneyTokenConfigurationFieldsProps>> = {
  [HoneyTokenType.AWS]: AwsHoneyTokenConfigurationFields,
  [HoneyTokenType.OpenAI]: OpenAIHoneyTokenConfigurationFields
};

type Props = THoneyTokenConfigurationFieldsProps & {
  environments?: ProjectEnv[];
};

export const HoneyTokenConfigurationFields = ({ environments, ...providerProps }: Props) => {
  const { control, setValue } = useFormContext<THoneyTokenForm>();
  const type = useWatch({ control, name: "type" });
  const ProviderFields = COMPONENT_MAP[type];

  return (
    <>
      {environments && (
        <Controller
          control={control}
          name="environment"
          render={({ field: { value }, fieldState: { error } }) => (
            <Field>
              <FieldLabel htmlFor="honey-token-environment">Environment</FieldLabel>
              <FieldContent>
                <Combobox
                  id="honey-token-environment"
                  value={value}
                  isClearable={false}
                  onValueChange={(environment) =>
                    setValue("environment", environment, {
                      shouldDirty: true,
                      shouldTouch: true,
                      shouldValidate: true
                    })
                  }
                  options={environments}
                  placeholder="Select an environment..."
                  getOptionLabel={(option) => option.name}
                  getOptionValue={(option) => option.id}
                  getOptionKeywords={(option) => [option.id]}
                  isError={Boolean(error)}
                />
              </FieldContent>
              {error && <FieldError>{error.message}</FieldError>}
            </Field>
          )}
        />
      )}
      <ProviderFields {...providerProps} />
    </>
  );
};
