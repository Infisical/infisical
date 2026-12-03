export const MCP_ENDPOINT_PATH = "/api/mcp";

// Marks a token as carrying the user's authorization unnarrowed, unlike the consented scopes an
// authorization-code token carries. A positive marker on purpose: absence has to keep meaning zero
// permissions, so a dropped claim fails closed.
export enum OauthDelegationMode {
  Full = "full"
}
