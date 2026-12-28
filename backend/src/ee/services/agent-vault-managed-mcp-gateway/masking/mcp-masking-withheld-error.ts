export class McpMaskingWithheldError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "McpMaskingWithheldError";
  }
}
