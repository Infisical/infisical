import { Badge } from "@infisical/cipher/ui/badge";
import { format, formatDistanceToNowStrict } from "date-fns";

// Proxies and MCP gateways both report in with a heartbeat, so they share one status.
export const ProxyStatus = ({
  proxy
}: {
  proxy: { heartbeat: string | null; isHealthy: boolean };
}) => {
  if (!proxy.heartbeat)
    return (
      <Badge tone="soft" dot>
        Not connected
      </Badge>
    );
  const heartbeat = new Date(proxy.heartbeat);
  return (
    <Badge
      reason={`Last seen ${formatDistanceToNowStrict(heartbeat)} ago, ${format(heartbeat, "MMM d, yyyy h:mm a")}`}
      tone={proxy.isHealthy ? "ok" : "warn"}
      dot
    >
      {proxy.isHealthy ? "Healthy" : "Unreachable"}
    </Badge>
  );
};
