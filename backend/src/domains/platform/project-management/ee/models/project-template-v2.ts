import { randomUUID } from "node:crypto";

import { ProjectType, TProjectTemplatesV2 } from "@app/db/schemas";
import { StateConflictError } from "@app/domains/lib/errors";

import { ProjectProductPolicy } from "../../ce/models/project-product-policies";
import { ProjectTemplateDefinition, TProjectTemplateDefinitionRecord } from "./project-template-definition";

export type TProjectTemplateV2Record = Omit<TProjectTemplatesV2, "definition"> & {
  definition: TProjectTemplateDefinitionRecord;
};

export class ProjectTemplateV2 {
  private constructor(
    private readonly idValue: string,
    private readonly orgIdValue: string,
    private nameValue: string,
    private descriptionValue: string | null,
    private readonly typeValue: ProjectType,
    private revisionValue: number,
    private definitionValue: ProjectTemplateDefinition,
    private readonly lastAppliedRevisionValue: number | null,
    private readonly lastAppliedAtValue: Date | null,
    private readonly lastAppliedByActorTypeValue: string | null,
    private readonly lastAppliedByActorIdValue: string | null,
    private readonly createdAtValue: Date,
    private updatedAtValue: Date
  ) {}

  static create(
    {
      orgId,
      name,
      description,
      type,
      definition
    }: {
      orgId: string;
      name: string;
      description?: string | null;
      type: ProjectType;
      definition: ProjectTemplateDefinition;
    },
    now: Date = new Date()
  ): ProjectTemplateV2 {
    ProjectTemplateV2.assertDefinitionFits(type, definition);
    return new ProjectTemplateV2(
      randomUUID(),
      orgId,
      name,
      description ?? null,
      type,
      1,
      definition,
      null,
      null,
      null,
      null,
      now,
      now
    );
  }

  static restore(record: TProjectTemplateV2Record): ProjectTemplateV2 {
    return new ProjectTemplateV2(
      record.id,
      record.orgId,
      record.name,
      record.description ?? null,
      record.type as ProjectType,
      record.revision,
      ProjectTemplateDefinition.restore(record.definition),
      record.lastAppliedRevision ?? null,
      record.lastAppliedAt ?? null,
      record.lastAppliedByActorType ?? null,
      record.lastAppliedByActorId ?? null,
      record.createdAt,
      record.updatedAt
    );
  }

  private static assertDefinitionFits(type: ProjectType, definition: ProjectTemplateDefinition) {
    const policy = ProjectProductPolicy.forType(type);
    policy.assertSupportsTemplates();
    policy.assertTemplateEnvironments({
      environments: definition.environmentCount ? definition.toJSON().environments.items : null,
      action: "create"
    });
  }

  get id(): string {
    return this.idValue;
  }

  get orgId(): string {
    return this.orgIdValue;
  }

  get name(): string {
    return this.nameValue;
  }

  get type(): ProjectType {
    return this.typeValue;
  }

  get revision(): number {
    return this.revisionValue;
  }

  get definition(): ProjectTemplateDefinition {
    return this.definitionValue;
  }

  belongsTo(orgId: string): boolean {
    return this.orgIdValue === orgId;
  }

  // The caller read the template at `basedOnRevision`; a save made since then is refused rather than overwritten.
  assertUnchangedSince(basedOnRevision: number): void {
    if (this.revisionValue !== basedOnRevision) {
      throw new StateConflictError({
        message: `Project template "${this.nameValue}" was changed by someone else since you loaded it (you edited revision ${basedOnRevision}, it is now at revision ${this.revisionValue}). Reload the template and make your changes again.`
      });
    }
  }

  // False when nothing changed, so the revision only moves when the template does.
  replaceContent(
    {
      name,
      description,
      definition
    }: { name: string; description: string | null; definition: ProjectTemplateDefinition },
    basedOnRevision: number,
    now: Date = new Date()
  ): boolean {
    this.assertUnchangedSince(basedOnRevision);
    ProjectTemplateV2.assertDefinitionFits(this.typeValue, definition);
    if (name === this.nameValue && description === this.descriptionValue && definition.equals(this.definitionValue)) {
      return false;
    }
    this.nameValue = name;
    this.descriptionValue = description;
    this.definitionValue = definition;
    this.revisionValue += 1;
    this.updatedAtValue = now;
    return true;
  }

  toJSON(): TProjectTemplateV2Record {
    return {
      id: this.idValue,
      orgId: this.orgIdValue,
      name: this.nameValue,
      description: this.descriptionValue,
      type: this.typeValue,
      revision: this.revisionValue,
      definition: this.definitionValue.toJSON(),
      lastAppliedRevision: this.lastAppliedRevisionValue,
      lastAppliedAt: this.lastAppliedAtValue,
      lastAppliedByActorType: this.lastAppliedByActorTypeValue,
      lastAppliedByActorId: this.lastAppliedByActorIdValue,
      createdAt: this.createdAtValue,
      updatedAt: this.updatedAtValue
    };
  }
}
