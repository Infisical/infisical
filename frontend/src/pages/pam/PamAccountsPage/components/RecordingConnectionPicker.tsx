import { useState } from "react";

import { useOrgAppConnectionCreation } from "@app/components/app-connections";
import { Combobox } from "@app/components/v3";
import { OrgPermissionSubjects, useOrgPermission } from "@app/context";
import { OrgPermissionAppConnectionActions } from "@app/context/OrgPermissionContext/types";
import { APP_CONNECTION_MAP, getAppConnectionProviderName } from "@app/helpers/appConnections";
import { TAppConnection, TAvailableAppConnection } from "@app/hooks/api/appConnections";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import {
  useListAppConnections,
  useListAvailableAppConnectionsForApps
} from "@app/hooks/api/appConnections/queries";

type TOption = TAvailableAppConnection & { app: AppConnection };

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
  // Org-level and Connect-filtered, which is what the backend checks; the full list needs org Read
  const { connections, isPending } = useListAvailableAppConnectionsForApps(apps);
  const { permission } = useOrgPermission();
  const canReadConnections = permission.can(
    OrgPermissionAppConnectionActions.Read,
    OrgPermissionSubjects.AppConnections
  );
  const { data: detailedConnections = [] } = useListAppConnections(undefined, {
    enabled: canReadConnections
  });
  // Shown until the connection list refetches after an inline create
  const [created, setCreated] = useState<TAppConnection | null>(null);

  const options: TOption[] = connections.filter((connection) => !connection.projectId);
  if (
    created &&
    apps.includes(created.app) &&
    !options.some(({ id: optionId }) => optionId === created.id)
  ) {
    options.push(created);
  }

  const creation = useOrgAppConnectionCreation<TOption>({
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
    getOptionValue: (option: TOption) => option.id,
    getOptionLabel: (option: TOption) => option.name,
    getOptionGroup:
      apps.length > 1 ? (option: TOption) => APP_CONNECTION_MAP[option.app].name : undefined,
    renderOption: (option: TOption) => {
      const detailed = detailedConnections.find(({ id: detailedId }) => detailedId === option.id);
      return (
        <span>
          {option.name}{" "}
          <span className="text-muted">
            (
            {detailed
              ? getAppConnectionProviderName(detailed)
              : APP_CONNECTION_MAP[option.app].name}
            )
          </span>
        </span>
      );
    },
    creation
  };

  return includeNone ? (
    <Combobox<TOption>
      {...sharedProps}
      clearAriaLabel="Clear connection"
      onValueChange={(option) => onChange(option?.id ?? null)}
    />
  ) : (
    <Combobox<TOption>
      {...sharedProps}
      isClearable={false}
      onValueChange={(option) => onChange(option.id)}
    />
  );
};
