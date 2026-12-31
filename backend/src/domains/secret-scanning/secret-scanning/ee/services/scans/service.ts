import type { TConnectionAccessService } from "@app/domains/platform/app-connections/ce/module";
import { ProjectPermissionSecretScanningDataSourceActions } from "@app/domains/platform/projects/ce/module";
import { isUserPrincipal } from "@app/lib/auth/principal";

import { Resource } from "../../models/resource";
import type { TScanRecord } from "../../models/scan";
import { SecretScanningScanTrigger } from "../../models/secret-scanning-enums";
import type { TResourceStore, TScanDetails, TScanStore } from "../dependencies";
import type { TDataSourceAccess, TDataSourceRef } from "../helpers/data-source-access";
import { viewDataSource } from "../helpers/data-source-connection";
import type { TDataSourceView } from "../helpers/data-source-view";
import type { TScanScheduler } from "../helpers/scan-scheduler";

export type TScansService = {
  listScans(input: TDataSourceRef): Promise<{ scans: TScanRecord[]; projectId: string }>;
  listScansWithDetails(input: TDataSourceRef): Promise<{ scans: (TScanRecord & TScanDetails)[]; projectId: string }>;
  // Scans the history of every resource of the data source, or of one.
  triggerScan(input: TDataSourceRef & { resourceId?: string }): Promise<TDataSourceView>;
};

export class ScansService implements TScansService {
  constructor(
    private readonly scanStore: Pick<TScanStore, "listByDataSourceId" | "listWithDetailsByDataSourceId">,
    private readonly resourceStore: Pick<TResourceStore, "findInDataSource">,
    private readonly dataSourceAccess: TDataSourceAccess,
    private readonly connectionAccessService: Pick<TConnectionAccessService, "findById">,
    private readonly scanScheduler: Pick<TScanScheduler, "scheduleFullScans">
  ) {}

  async listScans(ref: TDataSourceRef): Promise<{ scans: TScanRecord[]; projectId: string }> {
    const { id, projectId } = await this.dataSourceAccess.authorize({
      ...ref,
      action: ProjectPermissionSecretScanningDataSourceActions.ReadScans,
      planAttempt: "access Secret Scanning Resources"
    });

    const scans = await this.scanStore.listByDataSourceId(id);
    return { scans: scans.map((scan) => scan.toJSON()), projectId };
  }

  async listScansWithDetails(
    ref: TDataSourceRef
  ): Promise<{ scans: (TScanRecord & TScanDetails)[]; projectId: string }> {
    const { id, projectId } = await this.dataSourceAccess.authorize({
      ...ref,
      action: ProjectPermissionSecretScanningDataSourceActions.ReadScans,
      planAttempt: "access Secret Scanning Scans"
    });

    return { scans: await this.scanStore.listWithDetailsByDataSourceId(id), projectId };
  }

  async triggerScan({ resourceId, ...ref }: TDataSourceRef & { resourceId?: string }): Promise<TDataSourceView> {
    const { actor, dataSourceId } = ref;

    const dataSource = await this.dataSourceAccess.authorize({
      ...ref,
      action: ProjectPermissionSecretScanningDataSourceActions.TriggerScans,
      planAttempt: "trigger scan for Secret Scanning Data Source"
    });
    const view = await viewDataSource(this.connectionAccessService, dataSource);
    dataSource.assertCanBeScanned();

    let resourceExternalId: string | undefined;
    if (resourceId) {
      const resource = await this.resourceStore.findInDataSource({ dataSourceId, id: resourceId });
      if (!resource) throw Resource.notInDataSource({ resourceId, dataSourceId });
      resourceExternalId = resource.externalId;
    }

    await this.scanScheduler.scheduleFullScans({
      dataSourceId,
      trigger: SecretScanningScanTrigger.Manual,
      resourceExternalId,
      triggeredByUserId: isUserPrincipal(actor.principal) ? actor.principal.id : undefined
    });

    return view;
  }
}
