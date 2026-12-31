import type { TAppConnectionSummary } from "@app/domains/platform/app-connections/ce/module";

import type { DataSource, TDataSourceRecord } from "../../models/data-source";

export type TDataSourceConnectionView = Pick<TAppConnectionSummary, "id" | "name" | "app">;

export type TDataSourceView = Omit<TDataSourceRecord, "encryptedCredentials"> & {
  connection: TDataSourceConnectionView;
};

export const toDataSourceView = (dataSource: DataSource, connection: TDataSourceConnectionView): TDataSourceView => {
  const { encryptedCredentials, ...record } = dataSource.toJSON();

  return {
    ...record,
    connection: { id: connection.id, name: connection.name, app: connection.app }
  };
};
