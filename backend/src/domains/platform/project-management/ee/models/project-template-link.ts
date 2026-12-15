import { TProjectTemplateV2ProjectLinks } from "@app/db/schemas";

export enum ProjectTemplateLinkStatus {
  Pending = "pending",
  Applied = "applied",
  Failed = "failed",
  Skipped = "skipped"
}

export type TProjectTemplateLinkRecord = Omit<TProjectTemplateV2ProjectLinks, "status"> & {
  status: ProjectTemplateLinkStatus;
};

export class ProjectTemplateLink {
  private constructor(
    private readonly projectIdValue: string,
    private readonly templateIdValue: string,
    private readonly statusValue: ProjectTemplateLinkStatus,
    private readonly appliedRevisionValue: number | null,
    private readonly lastErrorValue: string | null,
    private readonly createdAtValue: Date,
    private readonly updatedAtValue: Date
  ) {}

  static create(
    { projectId, templateId }: { projectId: string; templateId: string },
    now: Date = new Date()
  ): ProjectTemplateLink {
    return new ProjectTemplateLink(projectId, templateId, ProjectTemplateLinkStatus.Pending, null, null, now, now);
  }

  static restore(record: TProjectTemplateLinkRecord): ProjectTemplateLink {
    return new ProjectTemplateLink(
      record.projectId,
      record.templateId,
      record.status,
      record.appliedRevision ?? null,
      record.lastError ?? null,
      record.createdAt,
      record.updatedAt
    );
  }

  get projectId(): string {
    return this.projectIdValue;
  }

  get templateId(): string {
    return this.templateIdValue;
  }

  toJSON(): TProjectTemplateLinkRecord {
    return {
      projectId: this.projectIdValue,
      templateId: this.templateIdValue,
      status: this.statusValue,
      appliedRevision: this.appliedRevisionValue,
      lastError: this.lastErrorValue,
      createdAt: this.createdAtValue,
      updatedAt: this.updatedAtValue
    };
  }
}
