import { useState } from "react";

import { useOrgAppConnectionCreation } from "@app/components/app-connections";
import { Combobox } from "@app/components/v3";
import { APP_CONNECTION_MAP, getAppConnectionProviderName } from "@app/helpers/appConnections";
import { TAppConnection } from "@app/hooks/api/appConnections";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { useListAppConnections } from "@app/hooks/api/appConnections/queries";

type Props = {
  id?: string;
  value: string | null;
  onChange: (value: string | null) => void;
  apps: AppConnection[];
  isError?: boolean;
  includeNone?: boolean;
};

export const RecordingConnectionPicker = ({
  id,
  value,
  onChange,
  apps,
  isError,
  includeNone
}: Props) => {
  const { data: connections = [], isPending } = useListAppConnections();
  // Shown until the connection list refetches after an inline create
  const [created, setCreated] = useState<TAppConnection | null>(null);

  const options = connections.filter(
    (connection) => apps.includes(connection.app) && !connection.projectId
  );
  if (
    created &&
    apps.includes(created.app) &&
    !options.some(({ id: optionId }) => optionId === created.id)
  ) {
    options.push(created);
  }

  const creation = useOrgAppConnectionCreation<TAppConnection>({
    apps,
    onCreated: (connection) => {
      setCreated(connection);
      onChange(connection.id);
    }
  });

  const appNames = apps.map((app) => APP_CONNECTION_MAP[app].name).join(" or ");
  const sharedProps = {
    id,
    options,
    value: options.find((option) => option.id === value) ?? null,
    isLoading: isPending,
    isError,
    placeholder: includeNone ? "None" : "Select a connection...",
    emptyMessage: `No ${appNames} connections found`,
    getOptionValue: (option: TAppConnection) => option.id,
    getOptionLabel: (option: TAppConnection) => option.name,
    getOptionGroup:
      apps.length > 1 ? (option: TAppConnection) => APP_CONNECTION_MAP[option.app].name : undefined,
    renderOption: (option: TAppConnection) => (
      <span>
        {option.name} <span className="text-muted">({getAppConnectionProviderName(option)})</span>
      </span>
    ),
    creation
  };

  return includeNone ? (
    <Combobox<TAppConnection>
      {...sharedProps}
      clearAriaLabel="Clear connection"
      onValueChange={(option) => onChange(option?.id ?? null)}
    />
  ) : (
    <Combobox<TAppConnection>
      {...sharedProps}
      isClearable={false}
      onValueChange={(option) => onChange(option.id)}
    />
  );
};
