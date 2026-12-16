import { IncidentContact, TIncidentContactRecord } from "../models/incident-contact";
import { TIncidentContactStore } from "../services/dependencies";

export class InMemoryIncidentContactStore implements TIncidentContactStore {
  private readonly rows = new Map<string, TIncidentContactRecord>();

  // Sub-org id to its root org id, for counting contacts in an org tree.
  readonly rootOrgIds = new Map<string, string>();

  async listByOrg(orgId: string): Promise<IncidentContact[]> {
    return [...this.rows.values()].filter((row) => row.orgId === orgId).map((row) => IncidentContact.restore(row));
  }

  async findByEmail(orgId: string, email: string): Promise<IncidentContact | null> {
    const row = [...this.rows.values()].find((candidate) => candidate.orgId === orgId && candidate.email === email);
    return row ? IncidentContact.restore(row) : null;
  }

  async countInOrgTree(rootOrgId: string): Promise<number> {
    return [...this.rows.values()].filter((row) => (this.rootOrgIds.get(row.orgId) ?? row.orgId) === rootOrgId).length;
  }

  async insert(contact: IncidentContact): Promise<IncidentContact> {
    const row = contact.toJSON();
    this.rows.set(row.id, row);
    return IncidentContact.restore(row);
  }

  async deleteById(orgId: string, id: string): Promise<IncidentContact | null> {
    const row = this.rows.get(id);
    if (!row || row.orgId !== orgId) return null;
    this.rows.delete(id);
    return IncidentContact.restore(row);
  }
}
