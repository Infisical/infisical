import { TReadOptions } from "@app/domains/lib/data-access";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";

import { sensitiveStringsOf } from "../../models/helpers/sensitive-strings";
import { TIacVariableStore } from "../dependencies";
import { decryptManyWithProjectKey } from "./project-cipher";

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
    for (const secret of sensitiveStringsOf(value, variables[index].isHcl)) secrets.add(secret);
  });
  return [...secrets].sort((a, b) => b.length - a.length);
};
