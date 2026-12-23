import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";

export enum IacVariableCategory {
  Terraform = "terraform",
  Environment = "env"
}

const TERRAFORM_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const ENVIRONMENT_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_KEY_LENGTH = 255;
const MAX_DESCRIPTION_LENGTH = 512;
export const IAC_VARIABLE_MAX_VALUE_BYTES = 256 * 1024;

export type TIacVariableRecord = {
  id: string;
  projectId: string;
  // Null for a project variable, which every stack of the project inherits unless it sets its own.
  stackId: string | null;
  key: string;
  category: IacVariableCategory;
  encryptedValue: Buffer;
  isSensitive: boolean;
  isHcl: boolean;
  description: string;
  updatedAt: Date;
};

type TIacVariableAttributes = Pick<TIacVariableRecord, "key" | "category" | "isSensitive" | "isHcl" | "description">;

const validate = (attributes: TIacVariableAttributes): TIacVariableAttributes => {
  const key = attributes.key.trim();
  if (!key || key.length > MAX_KEY_LENGTH) {
    throw new RuleViolationError({ message: `Variable key must be between 1 and ${MAX_KEY_LENGTH} characters` });
  }
  const pattern =
    attributes.category === IacVariableCategory.Terraform ? TERRAFORM_KEY_PATTERN : ENVIRONMENT_KEY_PATTERN;
  if (!pattern.test(key)) {
    throw new RuleViolationError({
      message:
        attributes.category === IacVariableCategory.Terraform
          ? `'${key}' is not a valid Terraform variable name. Use letters, digits, underscores and hyphens, starting with a letter or underscore.`
          : `'${key}' is not a valid environment variable name. Use letters, digits and underscores, starting with a letter or underscore.`
    });
  }
  if (attributes.isHcl && attributes.category !== IacVariableCategory.Terraform) {
    throw new RuleViolationError({ message: "Only Terraform variables can hold an HCL value" });
  }
  const description = attributes.description.trim();
  if (description.length > MAX_DESCRIPTION_LENGTH) {
    throw new RuleViolationError({
      message: `Variable description cannot be longer than ${MAX_DESCRIPTION_LENGTH} characters`
    });
  }
  return { ...attributes, key, description };
};

export class IacVariable {
  private constructor(private record: TIacVariableRecord) {}

  static create(
    input: TIacVariableAttributes & { projectId: string; stackId: string | null; encryptedValue: Buffer; now: Date }
  ): IacVariable {
    const { projectId, stackId, encryptedValue, now, ...attributes } = input;
    return new IacVariable({
      id: randomUUID(),
      projectId,
      stackId,
      encryptedValue,
      updatedAt: now,
      ...validate(attributes)
    });
  }

  static restore(record: TIacVariableRecord): IacVariable {
    return new IacVariable({ ...record });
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

  // A stack's variable replaces the project's variable of the same category and key.
  overrides(other: IacVariable): boolean {
    return this.record.category === other.record.category && this.record.key === other.record.key;
  }

  get key() {
    return this.record.key;
  }

  get category() {
    return this.record.category;
  }

  get isSensitive() {
    return this.record.isSensitive;
  }

  get isHcl() {
    return this.record.isHcl;
  }

  get encryptedValue() {
    return this.record.encryptedValue;
  }

  update(input: Partial<TIacVariableAttributes> & { encryptedValue?: Buffer; now: Date }): void {
    const { encryptedValue, now, ...changes } = input;
    // Clearing the flag would let anyone who can edit variables read a value they were never shown.
    if (this.record.isSensitive && changes.isSensitive === false && !encryptedValue) {
      throw new RuleViolationError({
        message: "A sensitive variable can only be made non-sensitive together with a new value"
      });
    }
    const { key, category, isSensitive, isHcl, description } = this.record;
    const next = validate({ key, category, isSensitive, isHcl, description, ...changes });
    this.record = {
      ...this.record,
      ...next,
      encryptedValue: encryptedValue ?? this.record.encryptedValue,
      updatedAt: now
    };
  }

  toJSON(): TIacVariableRecord {
    return { ...this.record };
  }
}
