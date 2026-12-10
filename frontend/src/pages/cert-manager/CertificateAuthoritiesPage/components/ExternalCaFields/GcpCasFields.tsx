import { Control, Controller } from "react-hook-form";

import { Field, FieldDescription, FieldError, FieldLabel, Input } from "@app/components/v3";
import { TAvailableAppConnection } from "@app/hooks/api/appConnections";
import { GcpCasTier } from "@app/hooks/api/ca";
import {
  GCP_CAS_CA_POOL_NAME_FORMAT,
  GCP_CAS_CA_POOL_NAME_PLACEHOLDER,
  GCP_CAS_TIER_NAME_MAP
} from "@app/hooks/api/ca/constants";

import { AppConnectionSelectField } from "./AppConnectionSelectField";
import { FormData } from "./schema";

type Props = {
  control: Control<FormData>;
  availableConnections: TAvailableAppConnection[];
  isPending: boolean;
  tier?: GcpCasTier;
};

export const GcpCasFields = ({ control, availableConnections, isPending, tier }: Props) => (
  <>
    <AppConnectionSelectField
      control={control}
      name="configuration.gcpConnection"
      label="GCP Connection"
      options={availableConnections}
      isLoading={isPending}
      tooltip="GCP App Connection provides the credentials used to communicate with Google Cloud Certificate Authority Service."
    />
    <Controller
      control={control}
      defaultValue=""
      name="configuration.caPoolName"
      render={({ field, fieldState: { error } }) => (
        <Field className="mb-4">
          <FieldLabel>
            CA Pool Name <span className="text-danger">*</span>
          </FieldLabel>
          <Input
            {...field}
            placeholder={GCP_CAS_CA_POOL_NAME_PLACEHOLDER}
            isError={Boolean(error)}
            autoComplete="off"
          />
          {!error && (
            <FieldDescription>
              {`The full resource name of the CA pool: ${GCP_CAS_CA_POOL_NAME_FORMAT}`}
            </FieldDescription>
          )}
          <FieldError errors={[error]} />
        </Field>
      )}
    />
    {tier && (
      <Field className="mb-4">
        <FieldLabel>Tier</FieldLabel>
        <Input value={GCP_CAS_TIER_NAME_MAP[tier]} disabled />
        <FieldDescription>
          Read from the CA pool in Google Cloud.
          {tier === GcpCasTier.DevOps && " Certificates from a DevOps tier pool can't be revoked."}
        </FieldDescription>
      </Field>
    )}
  </>
);
