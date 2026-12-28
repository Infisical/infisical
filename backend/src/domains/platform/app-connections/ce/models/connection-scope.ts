export class ConnectionScope {
  private constructor(
    readonly orgId: string,
    readonly projectId: string | null
  ) {}

  static of({ orgId, projectId }: { orgId: string; projectId?: string | null }) {
    return new ConnectionScope(orgId, projectId || null);
  }
}
