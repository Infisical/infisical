import { TReadOptions } from "@app/domains/lib/data-access";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";

import { sensitiveStringsOf } from "../../models/helpers/sensitive-strings";
import { IacVariable } from "../../models/iac-variable";
import { TIacStackRef, TIacVariableStore } from "../dependencies";
import { decryptManyWithProjectKey } from "./project-cipher";

// What a run of the stack receives: the project's variables, each replaced by the stack's own variable of the same
// category and key.
export const effectiveVariables = (variables: IacVariable[]): IacVariable[] => {
  const own = variables.filter((variable) => variable.stackId !== null);
  return [
    ...variables.filter(
      (variable) => variable.stackId === null && !own.some((stackVariable) => stackVariable.overrides(variable))
    ),
    ...own
  ];
};

// The sensitive variable values a stack's runs can see, prepared for substring masking: deduplicated and ordered
// longest first so a value that contains another is replaced whole. An overridden project value is included: a run
// queued before the override may have printed it. Decrypts, so call it before opening a transaction.
export const collectSensitiveVariableValues = async (
  variableStore: TIacVariableStore,
  kmsDataKeyService: TKmsDataKeyService,
  ref: TIacStackRef,
  options?: TReadOptions
): Promise<string[]> => {
  const variables = (await variableStore.listForStack(ref, options)).filter((variable) => variable.isSensitive);
  const values = (
    await decryptManyWithProjectKey(
      kmsDataKeyService,
      ref.projectId,
      variables.map((variable) => variable.encryptedValue)
    )
  ).map((buffer) => buffer.toString("utf8"));
  const secrets = new Set<string>();
  values.forEach((value, index) => {
    for (const secret of sensitiveStringsOf(value, variables[index].isHcl)) secrets.add(secret);
  });
  return [...secrets].sort((a, b) => b.length - a.length);
};
