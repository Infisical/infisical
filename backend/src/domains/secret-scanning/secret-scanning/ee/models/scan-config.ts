import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";

export type TScanConfigRecord = {
  id: string;
  projectId: string;
  content: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type TScanConfigView = { projectId: string; content: string | null; updatedAt: Date | null };

// A project's scanner configuration: the rules and allowlists its scans run with. Without content they run with the
// scanner's own.
export class ScanConfig {
  private constructor(
    readonly id: string,
    readonly projectId: string,
    readonly content: string | null,
    readonly createdAt: Date,
    readonly updatedAt: Date
  ) {}

  static create(input: { projectId: string; content: string | null }, now: Date = new Date()): ScanConfig {
    return ScanConfig.restore({ ...input, id: randomUUID(), createdAt: now, updatedAt: now });
  }

  static restore(record: TScanConfigRecord): ScanConfig {
    return new ScanConfig(record.id, record.projectId, record.content, record.createdAt, record.updatedAt);
  }

  static defaultFor(projectId: string): TScanConfigView {
    return { projectId, content: null, updatedAt: null };
  }

  static unparsable(): RuleViolationError {
    return new RuleViolationError({ message: "Unable to parse configuration: Check syntax and formatting." });
  }

  // An empty configuration is saved but never handed to the scanner, so there is nothing in it to check either.
  get customContent(): string | null {
    return this.content || null;
  }

  toJSON(): TScanConfigRecord {
    return {
      id: this.id,
      projectId: this.projectId,
      content: this.content,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    };
  }
}
