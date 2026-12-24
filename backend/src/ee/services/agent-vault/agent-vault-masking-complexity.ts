import RE2 from "re2";

// Imports nothing but re2: the managed MCP gateway's masking child loads this file, and that process must not pull in
// the app's config, logger or database code.

// A pattern must compile within this RE2 memory budget. It refuses the patterns that take seconds over a large reply,
// such as \pL{1,32} repeated, and passes every preset.
export const AGENT_VAULT_MASKING_PATTERN_MAX_MEM = 512 * 1024;

export const isMaskingPatternTooComplex = (pattern: string) => {
  try {
    // eslint-disable-next-line no-new
    new RE2.Set([pattern], "u", { maxMem: AGENT_VAULT_MASKING_PATTERN_MAX_MEM });
    return false;
  } catch {
    return true;
  }
};
