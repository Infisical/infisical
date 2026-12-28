export const MAX_KEY_LABEL_LENGTH = 64;

export const KEY_LABEL_PLACEHOLDER = "e.g. Production Q4 2026";

export const keyLabelError = (label: string) =>
  label.trim().length > MAX_KEY_LABEL_LENGTH
    ? `Label must be ${MAX_KEY_LABEL_LENGTH} characters or fewer`
    : undefined;
