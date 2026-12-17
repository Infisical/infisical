const bracketIpv6 = (host: string) => (host.includes(":") ? `[${host}]` : host);

/** Where a database or SSH service connects, as `host:port/database`. */
export const nativeTargetText = ({
  host,
  port,
  database
}: {
  host: string | null;
  port: number | null;
  database?: string | null;
}) => {
  if (!host) return "";
  const address = port ? `${bracketIpv6(host)}:${port}` : bracketIpv6(host);
  return database ? `${address}/${database}` : address;
};
