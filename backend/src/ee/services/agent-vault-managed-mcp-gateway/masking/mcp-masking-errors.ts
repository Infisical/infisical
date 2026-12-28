// The service's masking rules can't be applied here, so the service is refused rather than passing through what they
// were meant to hide. The message names the rule for the log; the member is only told to involve an admin.
export class McpMaskingUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpMaskingUnavailableError";
  }
}
