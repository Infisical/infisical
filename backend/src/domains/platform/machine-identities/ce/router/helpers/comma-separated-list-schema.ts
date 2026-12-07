import { z } from "zod";

// A comma separated allow list, stored with its entries trimmed and joined by ", ". Empty means unset.
export const commaSeparatedListSchema = z
  .string()
  .trim()
  .default("")
  .transform((data) => {
    if (data === "") return "";
    return data
      .split(",")
      .map((id) => id.trim())
      .join(", ");
  });
