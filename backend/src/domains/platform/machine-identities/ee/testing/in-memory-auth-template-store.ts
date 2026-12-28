import RE2 from "re2";

import { RuleViolationError } from "@app/domains/lib/errors";

import { InMemoryIdentityStore } from "../../ce/testing/in-memory-identity-store";
import { AuthTemplate, TAuthTemplateRecord } from "../models/auth-template";
import { TAuthTemplateChange, TAuthTemplateStore, TAuthTemplateUsage } from "../services/dependencies";

type TLinkedConfigs = { listLinkedIdentityIds(templateId: string): string[] };

const cloneRecord = (record: TAuthTemplateRecord): TAuthTemplateRecord => ({
  ...record,
  templateFields: Buffer.from(record.templateFields)
});

// The store matches LIKE '%<search>%', and the search is not escaped: % is any run of characters and _ any one.
const likePattern = (search: string) => {
  const body = search
    .toLowerCase()
    .split("")
    .map((char) => {
      if (char === "%") return ".*";
      if (char === "_") return ".";
      return char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("");
  return new RE2(`^.*${body}.*$`, "s");
};

// Reads usages from the in-memory identity store and the configs the method stores link, the way Postgres joins them.
export class InMemoryAuthTemplateStore implements TAuthTemplateStore {
  private rows = new Map<string, TAuthTemplateRecord>();

  // Insertion order breaks createdAt ties, newest first, as rows inserted in one millisecond would otherwise shuffle.
  private sequence = new Map<string, number>();

  private rootOrgIds = new Map<string, string>();

  constructor(
    private readonly identityStore: InMemoryIdentityStore,
    private readonly linkedConfigsByMethod: Record<string, TLinkedConfigs>
  ) {}

  async insert(template: AuthTemplate): Promise<AuthTemplate> {
    const now = new Date();
    const record = { ...cloneRecord(template.toJSON()), createdAt: now, updatedAt: now };
    if (this.rows.has(record.id)) throw new Error(`duplicate auth template ${record.id}`);
    this.rows.set(record.id, record);
    this.sequence.set(record.id, this.sequence.size);
    return AuthTemplate.restore(cloneRecord(record));
  }

  async update(
    id: string,
    { name, encryptedFields, gatewayColumns }: TAuthTemplateChange
  ): Promise<AuthTemplate | null> {
    const row = this.rows.get(id);
    if (!row) return null;
    if (name === undefined && !encryptedFields && !gatewayColumns) return AuthTemplate.restore(cloneRecord(row));
    const updated: TAuthTemplateRecord = {
      ...row,
      ...(name !== undefined && { name }),
      ...(encryptedFields && { templateFields: Buffer.from(encryptedFields) }),
      ...gatewayColumns,
      updatedAt: new Date()
    };
    this.rows.set(id, updated);
    return AuthTemplate.restore(cloneRecord(updated));
  }

  async deleteById(id: string): Promise<AuthTemplate | null> {
    const row = this.rows.get(id);
    if (!row) return null;
    this.rows.delete(id);
    return AuthTemplate.restore(cloneRecord(row));
  }

  async findInOrg({ id, orgId }: { id: string; orgId: string }): Promise<AuthTemplate | null> {
    const row = this.rows.get(id);
    return row && row.orgId === orgId ? AuthTemplate.restore(cloneRecord(row)) : null;
  }

  async findByIdForUpdate(id: string): Promise<AuthTemplate | null> {
    const row = this.rows.get(id);
    return row ? AuthTemplate.restore(cloneRecord(row)) : null;
  }

  // Sub-orgs aren't modelled here: a test places one under its root with placeInRoot.
  placeInRoot(orgId: string, rootOrgId: string) {
    this.rootOrgIds.set(orgId, rootOrgId);
  }

  async countInOrgTree(rootOrgId: string) {
    return [...this.rows.values()].filter((row) => (this.rootOrgIds.get(row.orgId) ?? row.orgId) === rootOrgId).length;
  }

  async listByOrg(
    orgId: string,
    { limit, offset, search }: { limit?: number; offset?: number; search?: string }
  ): Promise<{ templates: AuthTemplate[]; totalCount: number }> {
    const pattern = search ? likePattern(search) : undefined;
    const matching = this.newestFirst().filter(
      (row) => row.orgId === orgId && (!pattern || pattern.test(row.name.toLowerCase()))
    );
    const start = offset ?? 0;
    const page = matching.slice(start, limit === undefined ? undefined : start + limit);
    return { templates: page.map((row) => AuthTemplate.restore(cloneRecord(row))), totalCount: matching.length };
  }

  async listByAuthMethod({ orgId, authMethod }: { orgId: string; authMethod: string }): Promise<AuthTemplate[]> {
    return this.newestFirst()
      .filter((row) => row.orgId === orgId && row.authMethod === authMethod)
      .map((row) => AuthTemplate.restore(cloneRecord(row)));
  }

  async findUsages({
    templateId,
    authMethod
  }: {
    templateId: string;
    authMethod: string;
  }): Promise<TAuthTemplateUsage[]> {
    const configs = Object.hasOwn(this.linkedConfigsByMethod, authMethod)
      ? this.linkedConfigsByMethod[authMethod]
      : undefined;
    if (!configs) {
      throw new RuleViolationError({ message: `Templates with auth method '${authMethod}' are not supported` });
    }
    const usages = await Promise.all(
      configs.listLinkedIdentityIds(templateId).map(async (identityId) => {
        const identity = await this.identityStore.findById(identityId);
        return identity ? { identityId, identityName: identity.name, identityProjectId: identity.projectId } : null;
      })
    );
    return usages.filter((usage): usage is TAuthTemplateUsage => usage !== null);
  }

  snapshot(): unknown {
    return {
      rows: new Map([...this.rows].map(([id, row]) => [id, cloneRecord(row)])),
      sequence: new Map(this.sequence)
    };
  }

  restore(snapshot: unknown): void {
    const state = snapshot as { rows: Map<string, TAuthTemplateRecord>; sequence: Map<string, number> };
    this.rows = new Map([...state.rows].map(([id, row]) => [id, cloneRecord(row)]));
    this.sequence = new Map(state.sequence);
  }

  private newestFirst(): TAuthTemplateRecord[] {
    return [...this.rows.values()].sort(
      (a, b) =>
        b.createdAt.getTime() - a.createdAt.getTime() || (this.sequence.get(b.id) ?? 0) - (this.sequence.get(a.id) ?? 0)
    );
  }
}
