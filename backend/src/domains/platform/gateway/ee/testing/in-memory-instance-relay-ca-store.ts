import { DatabaseError } from "@app/lib/errors";

import { InstanceRelayCa, TInstanceRelayCaRecord } from "../models/instance-relay-ca";
import { TInstanceRelayCaStore } from "../services/dependencies";

export class InMemoryInstanceRelayCaStore implements TInstanceRelayCaStore {
  private row: TInstanceRelayCaRecord | null = null;

  async find(): Promise<InstanceRelayCa | null> {
    return this.row ? InstanceRelayCa.restore({ ...this.row }) : null;
  }

  // Postgres refuses a second row for the instance id with a unique violation, which the store wraps.
  async insert(ca: InstanceRelayCa): Promise<void> {
    if (this.row) {
      throw new DatabaseError({
        error: new Error("duplicate key value violates unique constraint"),
        name: "InsertInstanceRelayCa"
      });
    }
    this.row = ca.toJSON();
  }

  snapshot(): unknown {
    return this.row ? { ...this.row } : null;
  }

  restore(snapshot: unknown): void {
    const row = snapshot as TInstanceRelayCaRecord | null;
    this.row = row ? { ...row } : null;
  }
}
