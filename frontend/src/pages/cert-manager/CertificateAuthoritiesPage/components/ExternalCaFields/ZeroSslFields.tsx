import { Control } from "react-hook-form";

import { TAvailableAppConnection } from "@app/hooks/api/appConnections";

import { AppConnectionSelectField } from "./AppConnectionSelectField";
import { FormData } from "./schema";

type Props = {
  control: Control<FormData>;
  availableConnections: TAvailableAppConnection[];
  isPending: boolean;
};

export const ZeroSslFields = ({ control, availableConnections, isPending }: Props) => (
  <AppConnectionSelectField
    control={control}
    name="configuration.zerosslConnection"
    label="ZeroSSL Connection"
    options={availableConnections}
    isLoading={isPending}
    required
    tooltip="ZeroSSL App Connection provides the API access key used to place certificate orders."
  />
);
