import { TStoreLocks } from "@app/domains/lib/transactions";

// Project Management owns no tables in CE. Its runner only opens the transaction that Projects Core and Access
// Control join through their within(tx).
export type TProjectManagementStores = { locks: TStoreLocks };
