import { Badge } from "@infisical/cipher/ui/badge";
import { Text } from "@infisical/cipher/ui/text";

import {
  startedText,
  type TAccessToken,
  type TAgentStatus,
  tokenStatus
} from "./agent-connections";

export const TOKEN_STATUS_LABEL: Record<TAgentStatus, string> = {
  active: "Live",
  revoked: "Revoked",
  expired: "Expired"
};

// When a token stopped working, for the ones that have.
const endedAt = (token: TAccessToken) => token.revokedAt ?? token.expiresAt;

export const TokenStatus = ({ token }: { token: TAccessToken }) => {
  const status = tokenStatus(token);
  if (status === "active")
    return (
      <Badge tone="ok" dot>
        Live
      </Badge>
    );
  const ended = endedAt(token);
  return (
    <Text muted>{`${TOKEN_STATUS_LABEL[status]}${ended ? ` ${startedText(ended)}` : ""}`}</Text>
  );
};

export const onBehalfOfBadge = (token: TAccessToken) =>
  token.onBehalfOf ? (
    <Badge tone="soft" size="sm" collapse>
      {`On behalf of ${token.onBehalfOf}`}
    </Badge>
  ) : undefined;
