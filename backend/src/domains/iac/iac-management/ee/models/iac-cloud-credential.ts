import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";

import { IacRunJobType } from "./iac-run-job";

export enum IacCloudProvider {
  Aws = "aws"
}

// What AWS allows for an assumed role session. A role's own maximum, one hour unless raised, can be lower.
export const IAC_CLOUD_CREDENTIAL_MIN_SESSION_SECONDS = 15 * 60;
export const IAC_CLOUD_CREDENTIAL_MAX_SESSION_SECONDS = 12 * 60 * 60;
export const IAC_CLOUD_CREDENTIAL_DEFAULT_SESSION_SECONDS = 60 * 60;

const AWS_REGION_PATTERN = /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/;

export type TIacCloudCredentialRecord = {
  id: string;
  projectId: string;
  // Null for the project's credential, which every stack of the project uses unless it sets its own.
  stackId: string | null;
  provider: IacCloudProvider;
  appConnectionId: string;
  // Null plans with the same connection as applies.
  planAppConnectionId: string | null;
  region: string;
  sessionDurationSeconds: number;
};

type TIacCloudCredentialSettings = Pick<
  TIacCloudCredentialRecord,
  "appConnectionId" | "planAppConnectionId" | "region" | "sessionDurationSeconds"
>;

const validate = (settings: TIacCloudCredentialSettings): TIacCloudCredentialSettings => {
  const region = settings.region.trim();
  if (!AWS_REGION_PATTERN.test(region)) {
    throw new RuleViolationError({ message: `'${region}' is not an AWS region like us-east-1` });
  }
  const { sessionDurationSeconds } = settings;
  if (
    !Number.isInteger(sessionDurationSeconds) ||
    sessionDurationSeconds < IAC_CLOUD_CREDENTIAL_MIN_SESSION_SECONDS ||
    sessionDurationSeconds > IAC_CLOUD_CREDENTIAL_MAX_SESSION_SECONDS
  ) {
    throw new RuleViolationError({
      message: `The session length must be between ${IAC_CLOUD_CREDENTIAL_MIN_SESSION_SECONDS / 60} minutes and ${IAC_CLOUD_CREDENTIAL_MAX_SESSION_SECONDS / 3600} hours`
    });
  }
  return {
    ...settings,
    region,
    planAppConnectionId: settings.planAppConnectionId === settings.appConnectionId ? null : settings.planAppConnectionId
  };
};

export class IacCloudCredential {
  private constructor(private record: TIacCloudCredentialRecord) {}

  static create(
    input: TIacCloudCredentialSettings & { projectId: string; stackId: string | null }
  ): IacCloudCredential {
    const { projectId, stackId, ...settings } = input;
    return new IacCloudCredential({
      id: randomUUID(),
      projectId,
      stackId,
      provider: IacCloudProvider.Aws,
      ...validate(settings)
    });
  }

  static restore(record: TIacCloudCredentialRecord): IacCloudCredential {
    return new IacCloudCredential({ ...record });
  }

  // What a run of the stack uses: the stack's own credential, or else the project's.
  static effectiveFor(credentials: IacCloudCredential[]): IacCloudCredential | null {
    return (
      credentials.find((credential) => credential.record.stackId !== null) ??
      credentials.find((credential) => credential.record.stackId === null) ??
      null
    );
  }

  get id() {
    return this.record.id;
  }

  get projectId() {
    return this.record.projectId;
  }

  get stackId() {
    return this.record.stackId;
  }

  get region() {
    return this.record.region;
  }

  get sessionDurationSeconds() {
    return this.record.sessionDurationSeconds;
  }

  // A plan only reads, so it can run under a connection whose role cannot change anything.
  connectionIdFor(jobType: IacRunJobType): string {
    return jobType === IacRunJobType.Plan
      ? (this.record.planAppConnectionId ?? this.record.appConnectionId)
      : this.record.appConnectionId;
  }

  update(settings: TIacCloudCredentialSettings): void {
    this.record = { ...this.record, ...validate(settings) };
  }

  toJSON(): TIacCloudCredentialRecord {
    return { ...this.record };
  }
}
