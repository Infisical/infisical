import type { TKeyStoreFactory } from "@app/keystore/keystore";

// Just the key store calls domains use, so tests can swap in an in-memory one for Redis.
export type TDomainKeyStore = Pick<
  TKeyStoreFactory,
  | "getItem"
  | "getItems"
  | "getItemPrimary"
  | "setItemWithExpiry"
  | "setItemWithExpiryNX"
  | "deleteItem"
  | "deleteItemIfValue"
  | "deleteItemsByKeyIn"
  | "ttl"
  | "incrementBy"
  | "incrementByWithExpiry"
  | "incrementByAndRefreshExpiryIfUnderLimit"
  | "incrementByIfUnderLimitWithFixedExpiry"
  | "probeDistinctMember"
  | "pgIncrementBy"
  | "pgGetIntItem"
  | "streamAdd"
  | "streamCollect"
  | "streamTrim"
  | "acquireLock"
>;
