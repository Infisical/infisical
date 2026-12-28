import { z } from "zod";

export const projectNameSchema = z
  .string()
  .min(1, "Enter a project name")
  .max(64, "Use 64 characters or fewer");
