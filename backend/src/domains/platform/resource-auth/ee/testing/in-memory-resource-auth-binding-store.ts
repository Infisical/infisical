import { randomUUID } from "node:crypto";

import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { ResourceAuthMethodType } from "../../ce/models/auth-method";
import { TResourceRef } from "../../ce/models/resource-ref";
import { AwsAuthConfig } from "../models/aws-auth-config";
import { GcpAuthConfig } from "../models/gcp-auth-config";
import { KubernetesAuthConfig } from "../models/kubernetes-auth-config";
import { ResourceAuthBinding, TAuthConfig, TResourceAuthBindingRecord } from "../models/resource-auth-binding";
import { TResourceAuthBindingStore } from "../services/dependencies";

const withId = (config: TAuthConfig | null, id: string): TAuthConfig | null => {
  if (config instanceof AwsAuthConfig) return AwsAuthConfig.restore({ ...config.toJSON(), id });
  if (config instanceof GcpAuthConfig) return GcpAuthConfig.restore({ ...config.toJSON(), id });
  if (config instanceof KubernetesAuthConfig) return KubernetesAuthConfig.restore({ ...config.toJSON(), id });
  return null;
};

export class InMemoryResourceAuthBindingStore implements TResourceAuthBindingStore {
  private rows = new Map<string, TResourceAuthBindingRecord>();

  async findByResource(resource: TResourceRef): Promise<ResourceAuthBinding | null> {
    const row = [...this.rows.values()].find(
      (candidate) => candidate.resource.type === resource.type && candidate.resource.id === resource.id
    );
    return row ? ResourceAuthBinding.restore(row) : null;
  }

  async findById(id: string): Promise<ResourceAuthBinding | null> {
    if (!isUuidV4(id)) return null;
    const row = this.rows.get(id);
    return row ? ResourceAuthBinding.restore(row) : null;
  }

  async insert(binding: ResourceAuthBinding): Promise<void> {
    const taken = [...this.rows.values()].some(
      (row) => row.resource.type === binding.resource.type && row.resource.id === binding.resource.id
    );
    if (taken || this.rows.has(binding.id)) throw new Error("A binding already exists for this resource");
    this.rows.set(binding.id, { ...binding.toJSON(), config: withId(binding.config, randomUUID()) });
  }

  async save(binding: ResourceAuthBinding): Promise<void> {
    const existing = this.rows.get(binding.id);
    if (!existing) return;
    const sameMethod = existing.method === binding.method;
    const configId = sameMethod && existing.config?.id ? existing.config.id : randomUUID();
    this.rows.set(binding.id, {
      ...existing,
      method: binding.method,
      config: binding.method === ResourceAuthMethodType.Token ? null : withId(binding.config, configId),
      updatedAt: binding.updatedAt
    });
  }

  async listKubernetesReviewers(
    through: { gatewayId: string } | { gatewayPoolId: string }
  ): Promise<ResourceAuthBinding[]> {
    return [...this.rows.values()]
      .filter((row) => {
        if (!(row.config instanceof KubernetesAuthConfig)) return false;
        return "gatewayId" in through
          ? row.config.gatewayV2Id === through.gatewayId
          : row.config.gatewayPoolId === through.gatewayPoolId;
      })
      .map((row) => ResourceAuthBinding.restore(row));
  }

  snapshot(): unknown {
    return [...this.rows.values()].map((row) => ({ ...row, resource: { ...row.resource } }));
  }

  restore(snapshot: unknown): void {
    this.rows = new Map((snapshot as TResourceAuthBindingRecord[]).map((row) => [row.id, { ...row }]));
  }
}
