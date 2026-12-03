import { TStoreLocks } from "@app/domains/lib/transactions";

import { TGatewayLocks } from "../services/dependencies";

// Same lock names as Postgres, held by the in-memory runner's per-key mutexes.
export class InMemoryGatewayLocks implements TGatewayLocks {
  constructor(private readonly locks: TStoreLocks) {}

  instanceRelayCaInit() {
    return this.locks.acquire("instance-relay-config-init");
  }

  orgGatewayCaInit(orgId: string) {
    return this.locks.acquire(`org-gateway-v2-init:${orgId}`);
  }

  orgRelayCaInit(orgId: string) {
    return this.locks.acquire(`org-relay-config-init:${orgId}`);
  }

  pamSessionKey(gatewayId: string) {
    return this.locks.acquire(`gateway-pam-session-key:${gatewayId}`);
  }

  createGateway(orgId: string) {
    return this.locks.acquire(`create-gateway:${orgId}`);
  }
}
