import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";

import { ResourceAuthMethodType, TSettableAuthMethod } from "./auth-method";
import { AwsAuthConfig, TAwsAuthConfigRecord } from "./aws-auth-config";
import { GcpAuthConfig, TGcpAuthConfigRecord } from "./gcp-auth-config";
import { KubernetesAuthConfig, TKubernetesAuthConfigRecord } from "./kubernetes-auth-config";
import { TResourceRef } from "./resource-ref";

export type TAuthConfig = AwsAuthConfig | GcpAuthConfig | KubernetesAuthConfig;

export type TResourceAuthBindingRecord = {
  id: string;
  resource: TResourceRef;
  method: TSettableAuthMethod;
  config: TAuthConfig | null;
  createdAt: Date;
  updatedAt: Date;
};

export type TResourceAuthBindingJSON = Omit<TResourceAuthBindingRecord, "config"> & {
  config: TAwsAuthConfigRecord | TGcpAuthConfigRecord | TKubernetesAuthConfigRecord | null;
};

const assertConfigMatches = (method: TSettableAuthMethod, config: TAuthConfig | null) => {
  const matches =
    (method === ResourceAuthMethodType.Aws && config instanceof AwsAuthConfig) ||
    (method === ResourceAuthMethodType.Gcp && config instanceof GcpAuthConfig) ||
    (method === ResourceAuthMethodType.Kubernetes && config instanceof KubernetesAuthConfig) ||
    (method === ResourceAuthMethodType.Token && config === null);
  if (!matches) {
    throw new RuleViolationError({ message: `The ${method} auth method does not match the config provided` });
  }
};

// How one gateway, relay, KMIP server or Agent Vault proxy proves who it is when it enrolls. Exactly one method is
// current; switching replaces its config.
export class ResourceAuthBinding {
  private constructor(private record: TResourceAuthBindingRecord) {}

  static create(
    { resource, method, config }: { resource: TResourceRef; method: TSettableAuthMethod; config: TAuthConfig | null },
    now: Date = new Date()
  ): ResourceAuthBinding {
    assertConfigMatches(method, config);
    return new ResourceAuthBinding({ id: randomUUID(), resource, method, config, createdAt: now, updatedAt: now });
  }

  static restore(record: TResourceAuthBindingRecord): ResourceAuthBinding {
    return new ResourceAuthBinding({ ...record, resource: { ...record.resource } });
  }

  get id(): string {
    return this.record.id;
  }

  get resource(): TResourceRef {
    return { ...this.record.resource };
  }

  get method(): TSettableAuthMethod {
    return this.record.method;
  }

  get config(): TAuthConfig | null {
    return this.record.config;
  }

  get createdAt(): Date {
    return this.record.createdAt;
  }

  get updatedAt(): Date {
    return this.record.updatedAt;
  }

  get awsConfig(): AwsAuthConfig | null {
    return this.record.config instanceof AwsAuthConfig ? this.record.config : null;
  }

  get gcpConfig(): GcpAuthConfig | null {
    return this.record.config instanceof GcpAuthConfig ? this.record.config : null;
  }

  get kubernetesConfig(): KubernetesAuthConfig | null {
    return this.record.config instanceof KubernetesAuthConfig ? this.record.config : null;
  }

  changeMethod(method: TSettableAuthMethod, config: TAuthConfig | null, now: Date = new Date()): void {
    assertConfigMatches(method, config);
    this.record = { ...this.record, method, config, updatedAt: now };
  }

  toJSON(): TResourceAuthBindingJSON {
    return {
      ...this.record,
      resource: { ...this.record.resource },
      config: this.record.config ? this.record.config.toJSON() : null
    };
  }
}
