export type TStuckScansService = {
  // Sends queued full scans whose job never reached the queue again, then fails scans that stopped making progress. A
  // worker killed mid-scan never reaches its own failure path, so its scan would stay in progress forever. One scan
  // failing to be handled is only logged.
  recoverStuckScans(): Promise<void>;
};
