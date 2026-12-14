import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";

/** Where a connection lives: its organization, or one project inside it. */
export class ConnectionScope {
  private constructor(
    readonly orgId: string,
    readonly projectId: string | null
  ) {}

  static of({ orgId, projectId }: { orgId: string; projectId?: string | null }) {
    return new ConnectionScope(orgId, projectId || null);
  }

  get isProject() {
    return this.projectId !== null;
  }

  get label() {
    return this.projectId ? "project" : "organization";
  }

  /** The data key that encrypts the connection's credentials and configuration. */
  dataKey() {
    return this.projectId
      ? ({ type: KmsDataKey.SecretManager, projectId: this.projectId } as const)
      : ({ type: KmsDataKey.Organization, orgId: this.orgId } as const);
  }
}
