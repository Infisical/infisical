import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import { TTransaction } from "@app/domains/lib/transactions";

import { AuthTemplateMethod, TAuthTemplateLinks, TLinkedAuthTemplate } from "../dependencies";
import { TAuthTemplateLockStore, TAuthTemplateResolver } from "./dependencies";

export const AUTH_TEMPLATE_PLAN_MESSAGE =
  "Failed to use identity auth template due to plan restriction. Upgrade plan to access machine identity auth templates.";

// The template port the methods call. Without a registered resolver no template can be linked, which is how an
// instance without the auth templates feature answers a templateId.
export class AuthTemplateLinks implements TAuthTemplateLinks {
  private resolver?: TAuthTemplateResolver;

  constructor(private readonly deps: { lockStore: TAuthTemplateLockStore }) {}

  register(resolver: TAuthTemplateResolver): void {
    if (this.resolver) throw new Error("Machine Identities: an auth template resolver was already registered");
    this.resolver = resolver;
  }

  async resolveForLink(input: {
    actor: TActorContext;
    orgId: string;
    templateId: string;
    authMethod: AuthTemplateMethod;
    notFoundLabel: string;
    isAlreadyLinked?: boolean;
  }): Promise<TLinkedAuthTemplate> {
    if (!this.resolver) throw new RuleViolationError({ message: AUTH_TEMPLATE_PLAN_MESSAGE });
    return this.resolver.resolveForLink(input);
  }

  async findName(input: { orgId: string; templateId: string }): Promise<string | undefined> {
    return this.resolver?.findName(input);
  }

  within(tx: TTransaction) {
    return {
      assertUnchangedForLink: async (template: Pick<TLinkedAuthTemplate, "id" | "name" | "updatedAt">) => {
        const updatedAt = await this.deps.lockStore.findUpdatedAtForShare(template.id, tx);
        if (!updatedAt) {
          throw new EntityNotFoundError({
            message: `Auth template '${template.name}' was deleted while this request was in progress`
          });
        }
        if (updatedAt.getTime() !== template.updatedAt.getTime()) {
          throw new StateConflictError({
            message: `Auth template '${template.name}' was modified while this request was in progress. Retry the request.`
          });
        }
      }
    };
  }
}
