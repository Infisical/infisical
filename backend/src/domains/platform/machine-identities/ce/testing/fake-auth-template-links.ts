import { randomUUID } from "node:crypto";

import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import { TTransaction } from "@app/domains/lib/transactions";

import { AUTH_TEMPLATE_PLAN_MESSAGE } from "../services/auth-template-links/service";
import { AuthTemplateMethod, TAuthTemplateLinks, TLinkedAuthTemplate } from "../services/dependencies";

// Templates a test seeded, by ID. A test can turn the plan off, or change or delete a template between its resolve and
// the lock check, as a concurrent edit would.
export class FakeAuthTemplateLinks implements TAuthTemplateLinks {
  readonly templates = new Map<string, TLinkedAuthTemplate>();

  readonly resolved: { templateId: string; authMethod: AuthTemplateMethod; isAlreadyLinked?: boolean }[] = [];

  readonly locked: string[] = [];

  isPlanAllowed = true;

  // Runs on the lock check, before the template is compared.
  onLock?: (templateId: string) => void;

  seed(
    template: Partial<TLinkedAuthTemplate> & Pick<TLinkedAuthTemplate, "authMethod" | "fields">
  ): TLinkedAuthTemplate {
    const seeded: TLinkedAuthTemplate = {
      id: randomUUID(),
      name: "template",
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      gatewayId: null,
      gatewayV2Id: null,
      gatewayPoolId: null,
      ...template
    };
    this.templates.set(seeded.id, seeded);
    return seeded;
  }

  async resolveForLink({
    templateId,
    authMethod,
    notFoundLabel,
    isAlreadyLinked
  }: {
    actor: TActorContext;
    orgId: string;
    templateId: string;
    authMethod: AuthTemplateMethod;
    notFoundLabel: string;
    isAlreadyLinked?: boolean;
  }): Promise<TLinkedAuthTemplate> {
    if (!this.isPlanAllowed && !isAlreadyLinked) throw new RuleViolationError({ message: AUTH_TEMPLATE_PLAN_MESSAGE });
    this.resolved.push({ templateId, authMethod, isAlreadyLinked });
    const template = this.templates.get(templateId);
    if (!template || template.authMethod !== authMethod) {
      throw new EntityNotFoundError({ message: `${notFoundLabel} auth template with ID '${templateId}' not found` });
    }
    return { ...template, fields: { ...template.fields } };
  }

  async findName({ templateId }: { orgId: string; templateId: string }): Promise<string | undefined> {
    return this.templates.get(templateId)?.name;
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  within(_tx: TTransaction) {
    return {
      assertUnchangedForLink: async (template: Pick<TLinkedAuthTemplate, "id" | "name" | "updatedAt">) => {
        this.locked.push(template.id);
        this.onLock?.(template.id);
        const current = this.templates.get(template.id);
        if (!current) {
          throw new EntityNotFoundError({
            message: `Auth template '${template.name}' was deleted while this request was in progress`
          });
        }
        if (current.updatedAt.getTime() !== template.updatedAt.getTime()) {
          throw new StateConflictError({
            message: `Auth template '${template.name}' was modified while this request was in progress. Retry the request.`
          });
        }
      }
    };
  }
}
