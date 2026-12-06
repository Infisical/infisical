import { IdentityAuthMethod } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";

import { IdentityAuthMethodChange } from "../../models/identity-events";
import { TAuthMethodChange, TManagedIdentity } from "../dependencies";

// Builds the change a method's service hands to authMethodAdminService.runChange.
export const authMethodChange =
  (authMethod: IdentityAuthMethod) =>
  (
    managed: TManagedIdentity,
    actor: TActorContext,
    change: IdentityAuthMethodChange
  ): Omit<TAuthMethodChange, "credential"> & { actor: TActorContext } => ({
    identity: managed.identity,
    orgId: managed.orgId,
    authMethod,
    change,
    actor
  });
