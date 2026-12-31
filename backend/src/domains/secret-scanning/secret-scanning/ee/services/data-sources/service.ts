import type { TActorContext } from "@app/domains/lib/actor-context";
import type { TAlertChannelInput } from "@app/domains/platform/alerting/ce/module";

import type { TDataSourceSettingsInput, TNewDataSourceInput } from "../../models/data-source";
import type { SecretScanningAlertEvent } from "../../models/secret-scanning-alert-defaults";
import type { SecretScanningDataSource } from "../../models/secret-scanning-enums";
import type { TDataSourceDetails } from "../dependencies";
import type { TDataSourceRef } from "../helpers/data-source-access";
import type { TDataSourceView } from "../helpers/data-source-view";

export type TListDataSourcesInput = {
  actor: TActorContext;
  projectId: string;
  type?: SecretScanningDataSource;
};

export type TGetDataSourceByNameInput = {
  actor: TActorContext;
  projectId: string;
  type: SecretScanningDataSource;
  name: string;
};

export type TNewDataSourceAlert = { eventType: SecretScanningAlertEvent; channels: TAlertChannelInput[] };

export type TCreateDataSourceInput = TNewDataSourceInput & {
  actor: TActorContext;
  // Leave out for the default alerts, which go to the project's admins.
  alerts?: TNewDataSourceAlert[];
};

export type TUpdateDataSourceInput = TDataSourceRef & TDataSourceSettingsInput;

export type TDataSourceWithDetails = TDataSourceView & TDataSourceDetails;

export type TDataSourcesService = {
  listDataSources(input: TListDataSourcesInput): Promise<TDataSourceView[]>;
  listDataSourcesWithDetails(input: TListDataSourcesInput): Promise<TDataSourceWithDetails[]>;
  getDataSourceById(input: TDataSourceRef): Promise<TDataSourceView>;
  getDataSourceByName(input: TGetDataSourceByNameInput): Promise<TDataSourceView>;
  // Resources are not added here: a caller that wants every accessible one adds them after, with addAllResources.
  createDataSource(input: TCreateDataSourceInput): Promise<TDataSourceView>;
  updateDataSource(
    input: TUpdateDataSourceInput
  ): Promise<{ dataSource: TDataSourceView; isDiscoveryNewlyEnabled: boolean }>;
  deleteDataSource(input: TDataSourceRef): Promise<TDataSourceView>;
};
