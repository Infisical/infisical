import type { TActorContext } from "@app/domains/lib/actor-context";
import type { TConnectionAccessService } from "@app/domains/platform/app-connections/ce/module";

import { DataSource } from "../../models/data-source";
import { SECRET_SCANNING_DATA_SOURCE_CONNECTION_MAP } from "../../models/secret-scanning-connection-map";
import type { TSecretScanningConnectedDataSource } from "../../models/secret-scanning-types";
import { type TDataSourceView, toDataSourceView } from "./data-source-view";

type TDataSourceConnection = TSecretScanningConnectedDataSource["connection"];

// A connection is deleted only with its data source, so one that is missing means the data source is gone too.
const connectionIdOf = ({ connectionId, type, id }: DataSource): string => {
  if (!connectionId) throw DataSource.notFound({ type, id });
  return connectionId;
};

// Refuses an actor who may not use the connection.
export const connectDataSource = async (
  connectionAccessService: Pick<TConnectionAccessService, "connectForProject">,
  dataSource: DataSource,
  actor: TActorContext
): Promise<TDataSourceConnection> =>
  connectionAccessService.connectForProject<TDataSourceConnection>(
    SECRET_SCANNING_DATA_SOURCE_CONNECTION_MAP[dataSource.type],
    { connectionId: connectionIdOf(dataSource), projectId: dataSource.projectId },
    actor
  );

// Checks no access to the connection: for undoing what the data source set up with it.
export const revealDataSourceConnection = async (
  connectionAccessService: Pick<TConnectionAccessService, "reveal">,
  dataSource: DataSource
): Promise<TDataSourceConnection> => {
  const connection = await connectionAccessService.reveal<TDataSourceConnection>(connectionIdOf(dataSource));
  if (!connection) throw DataSource.notFound({ type: dataSource.type, id: dataSource.id });
  return connection;
};

export const viewDataSource = async (
  connectionAccessService: Pick<TConnectionAccessService, "findById">,
  dataSource: DataSource
): Promise<TDataSourceView> => {
  const connection = await connectionAccessService.findById(connectionIdOf(dataSource));
  if (!connection) throw DataSource.notFound({ type: dataSource.type, id: dataSource.id });
  return toDataSourceView(dataSource, connection);
};
