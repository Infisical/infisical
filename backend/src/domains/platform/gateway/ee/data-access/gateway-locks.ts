import { Knex } from "knex";

import { pgAdvisoryLockHashText } from "@app/lib/crypto/hashtext";
import { DatabaseError } from "@app/lib/errors";

import { TGatewayLocks } from "../services/dependencies";

// Frozen: pods of the previous release take these exact ids (legacy PgSqlLock). Changing an id or the hash would let
// an old and a new pod create the same CA or exceed the gateway limit at once during a deploy.
export const GATEWAY_LOCK_IDS = {
  instanceRelayCaInit: () => pgAdvisoryLockHashText("instance-relay-config-init"),
  orgGatewayCaInit: (orgId: string) => pgAdvisoryLockHashText(`org-gateway-v2-init:${orgId}`),
  orgRelayCaInit: (orgId: string) => pgAdvisoryLockHashText(`org-relay-config-init:${orgId}`),
  pamSessionKey: (gatewayId: string) => pgAdvisoryLockHashText(`gateway-pam-session-key:${gatewayId}`),
  createGateway: (orgId: string) => pgAdvisoryLockHashText(`create-gateway:${orgId}`)
};

export class PostgresGatewayLocks implements TGatewayLocks {
  constructor(private readonly trx: Knex) {}

  instanceRelayCaInit() {
    return this.acquire(GATEWAY_LOCK_IDS.instanceRelayCaInit());
  }

  orgGatewayCaInit(orgId: string) {
    return this.acquire(GATEWAY_LOCK_IDS.orgGatewayCaInit(orgId));
  }

  orgRelayCaInit(orgId: string) {
    return this.acquire(GATEWAY_LOCK_IDS.orgRelayCaInit(orgId));
  }

  pamSessionKey(gatewayId: string) {
    return this.acquire(GATEWAY_LOCK_IDS.pamSessionKey(gatewayId));
  }

  createGateway(orgId: string) {
    return this.acquire(GATEWAY_LOCK_IDS.createGateway(orgId));
  }

  private async acquire(id: number) {
    try {
      await this.trx.raw("SELECT pg_advisory_xact_lock(?)", [id]);
    } catch (error) {
      throw new DatabaseError({ error, name: "AcquireGatewayLock" });
    }
  }
}

const refuseOutsideTransaction = (): Promise<void> =>
  Promise.reject(new Error("Gateway locks are only available inside a transaction"));

// For stores used outside a transaction. A lock there would be released at once, so they refuse.
export const noGatewayLocks: TGatewayLocks = {
  instanceRelayCaInit: refuseOutsideTransaction,
  orgGatewayCaInit: refuseOutsideTransaction,
  orgRelayCaInit: refuseOutsideTransaction,
  pamSessionKey: refuseOutsideTransaction,
  createGateway: refuseOutsideTransaction
};
