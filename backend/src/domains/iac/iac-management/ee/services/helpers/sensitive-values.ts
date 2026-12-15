import { TReadOptions } from "@app/domains/lib/data-access";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";

import { TIacVariableStore } from "../dependencies";
import { decryptManyWithProjectKey } from "./project-cipher";

// Below this, a value is too short to mask without turning common text into redactions. Matches the gateway run-log
// masker's threshold so the plan and state summaries hide exactly the values the log does.
const MIN_MASKABLE_LENGTH = 4;
const HCL_STRING = /"((?:[^"\\]|\\.)*)"/g;

// Every string worth masking for one sensitive variable: the value itself, and for an HCL value its quoted members,
// which the engine prints on their own. Mirrors the gateway masker so a member hidden in the log is hidden here too.
const secretsFromValue = (value: string, isHcl: boolean): string[] => {
  const secrets = value.length >= MIN_MASKABLE_LENGTH ? [value] : [];
  if (!isHcl) return secrets;
  for (const [, inner] of value.matchAll(HCL_STRING)) {
    try {
      const member = JSON.parse(`"${inner}"`) as string;
      if (member.length >= MIN_MASKABLE_LENGTH) secrets.push(member);
    } catch {
      // not a JSON string literal; the raw form below still covers it
    }
    if (inner.length >= MIN_MASKABLE_LENGTH) secrets.push(inner);
  }
  return secrets;
};

// A project's sensitive variable values, prepared for substring masking: deduplicated and ordered longest first so a
// value that contains another is replaced whole. Decrypts, so call it before opening a transaction.
export const collectSensitiveVariableValues = async (
  variableStore: TIacVariableStore,
  kmsDataKeyService: TKmsDataKeyService,
  projectId: string,
  options?: TReadOptions
): Promise<string[]> => {
  const variables = (await variableStore.listByProjectId(projectId, options)).filter(
    (variable) => variable.isSensitive
  );
  const values = (
    await decryptManyWithProjectKey(
      kmsDataKeyService,
      projectId,
      variables.map((variable) => variable.encryptedValue)
    )
  ).map((buffer) => buffer.toString("utf8"));
  const secrets = new Set<string>();
  values.forEach((value, index) => {
    for (const secret of secretsFromValue(value, variables[index].isHcl)) secrets.add(secret);
  });
  return [...secrets].sort((a, b) => b.length - a.length);
};
