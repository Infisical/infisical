import { Combobox, ProviderIcon } from "@app/components/v3";
import { useProject } from "@app/context";
import { APP_CONNECTION_MAP } from "@app/helpers/appConnections";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { useListAvailableAppConnections } from "@app/hooks/api/appConnections/queries";
import { useOrgConnectionCreation } from "@app/pages/organization/AppConnections/AppConnectionsPage/components";

type ConnectionOption = { id: string; name: string };

type Props = {
  app: AppConnection;
  value: ConnectionOption | null;
  onChange: (value: ConnectionOption) => void;
  isError?: boolean;
};

export const InfraConnectionPicker = ({ app, value, onChange, isError }: Props) => {
  const { projectId } = useProject();
  const { data: connections = [], isPending } = useListAvailableAppConnections(app, projectId);
  const creation = useOrgConnectionCreation<ConnectionOption>(app, (connection) =>
    onChange({ id: connection.id, name: connection.name })
  );
  const { name: appName, image } = APP_CONNECTION_MAP[app];

  const options: ConnectionOption[] = connections.map(({ id, name }) => ({ id, name }));
  // A saved connection can be missing from the list (removed, or no longer shared with this project).
  if (value?.id && !options.some((option) => option.id === value.id)) options.unshift(value);

  const renderOption = (option: ConnectionOption) => (
    <span className="flex min-w-0 items-center gap-2">
      <ProviderIcon alt={`${appName} connection`} icon={image} className="w-4 shrink-0" />
      <span className="truncate">{option.name}</span>
    </span>
  );

  return (
    <Combobox
      value={value?.id ? value : null}
      isClearable={false}
      onValueChange={onChange}
      options={options}
      isLoading={isPending}
      isError={isError}
      placeholder={`Select a ${appName} connection...`}
      getOptionLabel={(option) => option.name}
      getOptionValue={(option) => option.id}
      renderOption={renderOption}
      renderValue={renderOption}
      creation={creation}
      modal
    />
  );
};
