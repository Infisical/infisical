// Text the model reads that an admin didn't write: a request's details and every tool result. It goes to the model
// as JSON, never into the system prompt, with "<" escaped so it can't close the tag it is wrapped in and pose as
// instructions; the model reads the JSON escape fine.
export class UntrustedData {
  // How much of one tool result the model sees.
  static readonly MAX_TOOL_RESULT_LENGTH = 8000;

  private constructor(private readonly json: string) {}

  static of(value: unknown): UntrustedData {
    return new UntrustedData(JSON.stringify(value ?? null).replaceAll("<", "\\u003c"));
  }

  toJson(): string {
    return this.json;
  }

  // The caller writes the sentence before it, saying that everything inside the tag is untrusted.
  toBlock(): string {
    return `<request>\n${this.json}\n</request>`;
  }

  fitsToolResult(limit = UntrustedData.MAX_TOOL_RESULT_LENGTH): boolean {
    return this.json.length <= limit;
  }

  toToolResultContent(limit = UntrustedData.MAX_TOOL_RESULT_LENGTH): string {
    return this.json.length > limit ? `${this.json.slice(0, limit)}... (truncated)` : this.json;
  }
}
