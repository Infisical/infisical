import { EntityNotFoundError } from "@app/domains/lib/errors";

// The org has never connected a gateway, so no certificate can be issued for any of its gateways.
export class GatewayConfigNotFoundError extends EntityNotFoundError {
  constructor(orgId: string) {
    super({ message: `Gateway Config for org ${orgId} not found.` });
  }
}
