export type TPolicySecretEnvironmentRecord = { policyId: string; envId: string; secretPath: string };

// An environment and secret path a secrets management policy governs. A policy holds one per environment.
export class PolicySecretEnvironment {
  private constructor(
    readonly policyId: string,
    readonly envId: string,
    readonly secretPath: string
  ) {}

  static restore(record: TPolicySecretEnvironmentRecord): PolicySecretEnvironment {
    return new PolicySecretEnvironment(record.policyId, record.envId, record.secretPath);
  }

  toJSON(): TPolicySecretEnvironmentRecord {
    return { policyId: this.policyId, envId: this.envId, secretPath: this.secretPath };
  }
}
