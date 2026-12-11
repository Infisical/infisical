export const MCP_PUBLIC_URL_MAX_LENGTH = 2048;

// Same rule as the server's parseMcpPublicUrl: a URL parser lets $ ( ) ` ; & through in a host, and members paste the
// URL into shell setup commands. The parser has already validated a bracketed IPv6 literal.
const DNS_NAME_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

const isPlainHost = (hostname: string) =>
  (hostname.startsWith("[") && hostname.endsWith("]")) || DNS_NAME_PATTERN.test(hostname);

export const MCP_PUBLIC_URL_SHAPE_ERROR =
  "Enter only the https address, with no path, such as https://mcp.example.com.";
export const MCP_PUBLIC_URL_HOST_ERROR =
  "Enter a public URL with a plain host name, such as https://mcp.acme.com.";

// The origin the server would store, or an error message when the value can't be one. Only the shape is checked here:
// the server refuses Infisical's own address and a URL another MCP gateway uses.
export const parseMcpPublicUrl = (
  value: string
): { origin: string; error?: never } | { origin?: never; error: string } => {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return { error: MCP_PUBLIC_URL_SHAPE_ERROR };
  }
  const isLocalhost = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocalhost)) {
    return { error: MCP_PUBLIC_URL_SHAPE_ERROR };
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    return { error: MCP_PUBLIC_URL_SHAPE_ERROR };
  }
  if (url.hostname.endsWith(".")) url.hostname = url.hostname.replace(/\.+$/, "");
  if (!isPlainHost(url.hostname)) return { error: MCP_PUBLIC_URL_HOST_ERROR };
  return { origin: url.origin };
};

export const toMcpOrigin = (value: string) => parseMcpPublicUrl(value).origin ?? null;
