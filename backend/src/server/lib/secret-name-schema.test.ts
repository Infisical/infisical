import { describe, expect, test } from "vitest";

import { BaseSecretNameSchema, SECRET_NAME_DOLLAR_SIGN, SECRET_NAME_MAX_LENGTH, SecretNameSchema } from "./schemas";

const EMOJI = "\u{1F511}";

describe("secret name length", () => {
  test("accepts a stored name that fills the column with emoji", () => {
    const name = EMOJI.repeat(SECRET_NAME_MAX_LENGTH);
    expect(name.length).toBe(SECRET_NAME_MAX_LENGTH * 2);

    expect(BaseSecretNameSchema.safeParse(name).success).toBe(true);
    expect(SecretNameSchema.safeParse(name).success).toBe(true);
  });

  test("refuses a name one character over the column", () => {
    for (const name of ["a".repeat(SECRET_NAME_MAX_LENGTH + 1), EMOJI.repeat(SECRET_NAME_MAX_LENGTH + 1)]) {
      const result = SecretNameSchema.safeParse(name);
      expect(result.success).toBe(false);
      expect(result.error?.issues[0].message).toBe("Secret name must be 500 or fewer characters");
    }
  });

  test("accepts a plain name at the limit", () => {
    expect(SecretNameSchema.safeParse("a".repeat(SECRET_NAME_MAX_LENGTH)).success).toBe(true);
  });
});

describe("secret name characters", () => {
  test("refuses a name with a dollar sign", () => {
    for (const name of ["$DB", "DB$", "NEW$&X", "$'$'"]) {
      const result = SecretNameSchema.safeParse(name);
      expect(result.success).toBe(false);
      expect(result.error?.issues[0].message).toBe(SECRET_NAME_DOLLAR_SIGN);
    }
  });

  test("still accepts a dollar sign when looking up an existing name", () => {
    expect(BaseSecretNameSchema.safeParse("LEGACY$NAME").success).toBe(true);
  });
});
