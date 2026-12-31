import type { TActorContext } from "@app/domains/lib/actor-context";
import type { TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  ProjectPermissionSecretScanningDataSourceActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";

import { DataSource } from "../../models/data-source";
import type { SecretScanningDataSource } from "../../models/secret-scanning-enums";
import type { TDataSourceStore, TSecretScanningPermissionService } from "../dependencies";
import { assertSecretScanningOnPlan, type TSecretScanningAttempt } from "./assert-secret-scanning-on-plan";

// A data source as its type's routes address it.
export type TDataSourceRef = { actor: TActorContext; type: SecretScanningDataSource; dataSourceId: string };

export type TAuthorizeDataSourceInput = TDataSourceRef & {
  action: ProjectPermissionSecretScanningDataSourceActions;
  // Left out where an org that downgraded must still get through.
  planAttempt?: TSecretScanningAttempt;
};

export type TDataSourceAccess = {
  // Returns the data source once the plan, then its project's permissions, then its type allow the call.
  authorize(input: TAuthorizeDataSourceInput): Promise<DataSource>;
};

export class DataSourceAccess implements TDataSourceAccess {
  constructor(
    private readonly dataSourceStore: Pick<TDataSourceStore, "findById">,
    private readonly permissionService: TSecretScanningPermissionService,
    private readonly licenseService: Pick<TLicenseService, "getPlan">
  ) {}

  async authorize({ actor, type, dataSourceId, action, planAttempt }: TAuthorizeDataSourceInput): Promise<DataSource> {
    if (planAttempt) {
      await assertSecretScanningOnPlan(this.licenseService, { orgId: actor.org.id, attempt: planAttempt });
    }

    const dataSource = await this.dataSourceStore.findById(dataSourceId);
    if (!dataSource) throw DataSource.notFound({ type, id: dataSourceId });

    const permission = await this.permissionService.getSecretScanningPermission({
      actor,
      projectId: dataSource.projectId
    });
    permission.assert({ action, subject: ProjectPermissionSub.SecretScanningDataSources });

    dataSource.assertType(type);

    return dataSource;
  }
}
