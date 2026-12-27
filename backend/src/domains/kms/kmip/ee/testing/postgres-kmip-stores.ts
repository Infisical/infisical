import { TDbClient } from "@app/db";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { TransactionRunner } from "@app/domains/lib/transactions";

import { PostgresKmipLocks } from "../data-access/kmip-locks";
import { KmipServerCertificateStore } from "../data-access/kmip-server-certificate-store";
import { KmipServerStore } from "../data-access/kmip-server-store";
import { OrgKmipCaStore } from "../data-access/org-kmip-ca-store";
import { TKmipServerStore, TKmipStores } from "../services/dependencies";

// `inTransaction` replaces the server store the transaction hands out, for a test that fails one of its writes.
export const buildPostgresKmipStores = (
  db: TDbClient,
  { inTransaction = (store) => store }: { inTransaction?: (store: TKmipServerStore) => TKmipServerStore } = {}
) => {
  const connection = poolStoreConnection(db, () => db);
  return {
    kmipServerStore: new KmipServerStore(connection),
    kmipServerCertificateStore: new KmipServerCertificateStore(connection),
    orgKmipCaStore: new OrgKmipCaStore(connection),
    transactionRunner: new TransactionRunner<TKmipStores>(db, (trx) => {
      const trxConnection = singleStoreConnection(trx);
      return {
        kmipServerStore: inTransaction(new KmipServerStore(trxConnection)),
        orgKmipCaStore: new OrgKmipCaStore(trxConnection),
        kmipLocks: new PostgresKmipLocks(trx)
      };
    })
  };
};
