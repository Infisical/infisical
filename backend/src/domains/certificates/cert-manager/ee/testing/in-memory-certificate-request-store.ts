import { randomUUID } from "node:crypto";

import { TCertificateRequestStore } from "../services/dependencies";

export class InMemoryCertificateRequestStore implements TCertificateRequestStore {
  private readonly certificateOf = new Map<string, string | null>();

  addRequest(certificateId: string | null): string {
    const id = randomUUID();
    this.certificateOf.set(id, certificateId);
    return id;
  }

  async listIdsByCertificateIds(certificateIds: string[]): Promise<string[]> {
    const wanted = new Set(certificateIds);
    return [...this.certificateOf.entries()]
      .filter(([, certificateId]) => certificateId !== null && wanted.has(certificateId))
      .map(([id]) => id);
  }
}
