export const liteLLMErrorMessage = (error: unknown) => (error instanceof Error ? error.message : "Unknown error");
