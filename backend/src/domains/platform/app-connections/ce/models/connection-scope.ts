import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";

export class ConnectionScope {
  private constructor(
    readonly orgId: string,
    readonly projectId: string | null
  ) {}

  static of({ orgId, projectId }: { orgId: string; projectId?: string | null }) {
    return new ConnectionScope(orgId, projectId || null);
  }

  dataKey() {
    return this.projectId
      ? ({ type: KmsDataKey.SecretManager, projectId: this.projectId } as const)
      : ({ type: KmsDataKey.Organization, orgId: this.orgId } as const);
  }
}
