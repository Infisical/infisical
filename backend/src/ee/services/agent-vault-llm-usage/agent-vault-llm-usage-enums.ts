export enum AgentVaultLlmProvider {
  Anthropic = "anthropic",
  OpenAi = "openai"
}

// Why the proxy couldn't read a request's tokens. The CLI defines these and the frontend explains each one.
export enum AgentVaultLlmUnknownUsageReason {
  StreamWithoutUsage = "stream_without_usage",
  Incomplete = "incomplete",
  Compressed = "compressed",
  Unrecognized = "unrecognized"
}

// The proxy sums calls only within a band, because some models charge more per token once one request's prompt
// passes a size. Each band's upper bound is a threshold some provider uses.
export enum AgentVaultLlmPromptBand {
  UpTo100k = "up_to_100k",
  UpTo200k = "up_to_200k",
  UpTo272k = "up_to_272k",
  Over272k = "over_272k"
}
