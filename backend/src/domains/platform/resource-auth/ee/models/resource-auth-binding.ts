import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";

import { ResourceAuthMethodType, TSettableAuthMethod } from "../../ce/models/auth-method";
import { TResourceRef } from "../../ce/models/resource-ref";
import { AwsAuthConfig, TAwsAuthConfigRecord } from "./aws-auth-config";
import { GcpAuthConfig, TGcpAuthConfigRecord } from "./gcp-auth-config";
import { KubernetesAuthConfig, TKubernetesAuthConfigRecord } from "./kubernetes-auth-config";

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
  private constructor(
    private readonly idValue: string,
    private readonly resourceValue: TResourceRef,
    private methodValue: TSettableAuthMethod,
    private configValue: TAuthConfig | null,
    private readonly createdAtValue: Date,
    private updatedAtValue: Date
  ) {}

  static create(
    { resource, method, config }: { resource: TResourceRef; method: TSettableAuthMethod; config: TAuthConfig | null },
    now: Date = new Date()
  ): ResourceAuthBinding {
    assertConfigMatches(method, config);
    return new ResourceAuthBinding(randomUUID(), { ...resource }, method, config, now, now);
  }

  static restore({
    id,
    resource,
    method,
    config,
    createdAt,
    updatedAt
  }: TResourceAuthBindingRecord): ResourceAuthBinding {
    return new ResourceAuthBinding(id, { ...resource }, method, config, createdAt, updatedAt);
  }

  get id(): string {
    return this.idValue;
  }

  get resource(): TResourceRef {
    return { ...this.resourceValue };
  }

  get method(): TSettableAuthMethod {
    return this.methodValue;
  }

  get config(): TAuthConfig | null {
    return this.configValue;
  }

  get createdAt(): Date {
    return this.createdAtValue;
  }

  get updatedAt(): Date {
    return this.updatedAtValue;
  }

  get awsConfig(): AwsAuthConfig | null {
    return this.configValue instanceof AwsAuthConfig ? this.configValue : null;
  }

  get gcpConfig(): GcpAuthConfig | null {
    return this.configValue instanceof GcpAuthConfig ? this.configValue : null;
  }

  get kubernetesConfig(): KubernetesAuthConfig | null {
    return this.configValue instanceof KubernetesAuthConfig ? this.configValue : null;
  }

  changeMethod(method: TSettableAuthMethod, config: TAuthConfig | null, now: Date = new Date()): void {
    assertConfigMatches(method, config);
    this.methodValue = method;
    this.configValue = config;
    this.updatedAtValue = now;
  }

  toJSON(): TResourceAuthBindingJSON {
    return {
      id: this.idValue,
      resource: { ...this.resourceValue },
      method: this.methodValue,
      config: this.configValue ? this.configValue.toJSON() : null,
      createdAt: this.createdAtValue,
      updatedAt: this.updatedAtValue
    };
  }
}
