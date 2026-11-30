import { isBase64 } from "@app/lib/base64";

const ENCRYPTION_KEY_BYTES = 32;

type TEncryptionKeyEnv = {
  ENCRYPTION_KEY?: string;
  ROOT_ENCRYPTION_KEY?: string;
};

// A legacy ENCRYPTION_KEY is 32 bytes of text, while a padded base64 256-bit key is 44 characters, so no value can be
// read both ways. Keep the check strict (padded, standard alphabet): a lenient decoder would also turn a 43-character
// or base64url value into 32 bytes.
export const isBase64EncryptionKey = (value: string | undefined): value is string =>
  Boolean(value) && isBase64(value as string) && Buffer.from(value as string, "base64").length === ENCRYPTION_KEY_BYTES;

// FIPS always reads ENCRYPTION_KEY as a base64 256-bit key. Outside FIPS, a value in that format is read the same way,
// so it moves to ROOT_ENCRYPTION_KEY, the slot the legacy tier and KMS Core already read as base64.
export const relabelEncryptionKeyEnv = <T extends TEncryptionKeyEnv>(
  cfg: T,
  { fipsEnabled }: { fipsEnabled: boolean }
): T => {
  if (!fipsEnabled && !isBase64EncryptionKey(cfg.ENCRYPTION_KEY)) return cfg;

  const relabelled = { ...cfg, ROOT_ENCRYPTION_KEY: cfg.ENCRYPTION_KEY };
  delete relabelled.ENCRYPTION_KEY;
  return relabelled;
};
