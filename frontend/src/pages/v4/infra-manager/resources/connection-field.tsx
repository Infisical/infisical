import { Field } from "@infisical/cipher/ui/field";

import type { AppConnection } from "@app/hooks/api/appConnections/enums";

import { useProjectScope } from "../../access/project/scope";
import { ConnectionCombobox } from "../../components/connection-combobox";
import { useOrgConnectionCreateAction } from "../../components/connection-create-action";
import { providerOf } from "../../components/provider-label";
import { useV4Adapter } from "../../data/adapters";

export type ConnectionValue = { id: string; name: string };

export const ConnectionField = ({
  app,
  value,
  description,
  error,
  onChange
}: {
  app: AppConnection;
  value: ConnectionValue;
  description?: string;
  error?: string;
  onChange: (value: ConnectionValue) => void;
}) => {
  const { projectId } = useProjectScope();
  const { data: connections, isPending } = useV4Adapter("infraManager").useAvailableConnections(
    app,
    projectId
  );
  const create = useOrgConnectionCreateAction({
    app,
    // The GitHub app is installed on GitHub, which comes back to this page with the new connection selected.
    redirect: {},
    onCreated: (connection) => onChange({ id: connection.id, name: connection.name })
  });
  const label = `${providerOf("app-connection", app)?.name ?? "App"} connection`;
  const pickable = [
    ...(connections ?? []),
    ...create.created.filter((entry) => !connections?.some(({ id }) => id === entry.id))
  ];
  // A saved connection can be missing from the list (removed, or seeded demo data).
  const options =
    value.id && !pickable.some(({ id }) => id === value.id) ? [value, ...pickable] : pickable;
  return (
    <>
      <Field label={label} description={description} error={error}>
        <ConnectionCombobox
          label={label}
          placeholder="Select a connection"
          connections={options}
          app={app}
          value={value.id}
          loading={isPending}
          invalid={Boolean(error)}
          footer={create.footer}
          onChange={(id) =>
            onChange({ id, name: options.find((entry) => entry.id === id)?.name ?? "" })
          }
        />
      </Field>
      {create.sheet}
    </>
  );
};
