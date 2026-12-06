import crypto from "node:crypto";

import { TIncidentContact } from "../models/incident-contact";
import { TIncidentContactStore } from "../services/dependencies";

export class InMemoryIncidentContactStore implements TIncidentContactStore {
  private readonly rows = new Map<string, TIncidentContact>();

  async listByOrg(orgId: string): Promise<TIncidentContact[]> {
    return [...this.rows.values()].filter((row) => row.orgId === orgId);
  }

  async findByEmail(orgId: string, email: string): Promise<TIncidentContact | null> {
    return [...this.rows.values()].find((row) => row.orgId === orgId && row.email === email) ?? null;
  }

  async insert(contact: { orgId: string; email: string }): Promise<TIncidentContact> {
    const now = new Date();
    const row = { id: crypto.randomUUID(), ...contact, createdAt: now, updatedAt: now };
    this.rows.set(row.id, row);
    return { ...row };
  }

  async deleteById(orgId: string, id: string): Promise<TIncidentContact | null> {
    const row = this.rows.get(id);
    if (!row || row.orgId !== orgId) return null;
    this.rows.delete(id);
    return row;
  }
}
