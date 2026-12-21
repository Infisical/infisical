type TBindingRow = {
  siteName?: string;
  ipAddress?: string;
  port?: number | string;
  hostname?: string;
};
type TAccountRow = { identity?: string };

const normalized = (part: unknown) =>
  String(part ?? "")
    .trim()
    .toLowerCase();

export const iisBindingKey = (b: TBindingRow) =>
  [b.siteName, b.ipAddress, b.port, b.hostname].map(normalized).join("|");

export const privateKeyAccountKey = (row?: TAccountRow) => normalized(row?.identity);

export const isSavedRowRemoved = <T>(
  saved: T[] | undefined,
  current: T[] | undefined,
  keyOf: (row: T) => string
) => {
  const listed = new Set((current ?? []).map(keyOf));
  return (saved ?? []).some((row) => !listed.has(keyOf(row)));
};

export const REMOVED_IIS_BINDING_NOTICE =
  "Removing a binding here doesn't change IIS. The binding keeps serving its current certificate until you change it on the server.";

export const REMOVED_KEY_ACCOUNT_NOTICE =
  "Removing an account here doesn't change the server. The account keeps Read access to the private key until you remove it on the server.";
