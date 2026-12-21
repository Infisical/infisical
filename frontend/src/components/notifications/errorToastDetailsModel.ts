import type { ComponentType } from "react";

import {
  formatedConditionsOperatorNames,
  PermissionConditionOperators
} from "@app/context/ProjectPermissionContext/types";
import { ApiErrorTypes, TApiErrors } from "@app/hooks/api/types";
import { formatValidationErrorPath } from "@app/lib/fn/permission";
import { camelCaseToSpaces } from "@app/lib/fn/string";

import { dismissNotification } from "./Notifications";

export type TToastIdRef = { current: string | number | undefined };

type TForbiddenError = Extract<TApiErrors, { error: ApiErrorTypes.ForbiddenError }>;
type TPermissionBoundaryError = Extract<
  TApiErrors,
  { error: ApiErrorTypes.PermissionBoundaryError }
>;

export type TValidationErrorDetailsProps = {
  serverResponse: TApiErrors;
  requestBody?: Record<string, unknown> | null;
  toastIdRef: TToastIdRef;
};

export type TForbiddenErrorDetailsProps = {
  details: NonNullable<TForbiddenError["details"]>;
  toastIdRef: TToastIdRef;
};

export type TMissingPermissionsDetailsProps = {
  missingPermissions: NonNullable<TPermissionBoundaryError["details"]>["missingPermissions"];
  toastIdRef: TToastIdRef;
};

export type TErrorToastDetailsRenderers = {
  ValidationErrorDetails: ComponentType<TValidationErrorDetailsProps>;
  ForbiddenErrorDetails: ComponentType<TForbiddenErrorDetailsProps>;
  MissingPermissionsDetails: ComponentType<TMissingPermissionsDetailsProps>;
};

// Main code may not import Cipher, so v4 hands its renderers in when it loads.
let v4ErrorToastDetails: TErrorToastDetailsRenderers | undefined;

export const registerV4ErrorToastDetails = (renderers: TErrorToastDetailsRenderers) => {
  v4ErrorToastDetails = renderers;
};

export const getV4ErrorToastDetails = () => v4ErrorToastDetails;

// The details dialog renders inside the toast, whose overlay keeps sonner's dismiss timer
// paused while open. Dismiss the toast on close so it does not linger afterwards.
export const dismissToastOnClose = (toastIdRef: TToastIdRef) => (open: boolean) => {
  if (!open && toastIdRef.current !== undefined) {
    dismissNotification(toastIdRef.current);
  }
};

export const getValidationIssues = ({
  serverResponse,
  requestBody
}: Pick<TValidationErrorDetailsProps, "serverResponse" | "requestBody">) => {
  if (
    serverResponse.error !== ApiErrorTypes.ValidationError ||
    !Array.isArray(serverResponse.message)
  ) {
    return null;
  }

  return serverResponse.message.map(({ message, path }) => ({
    key: path.join("."),
    field: formatValidationErrorPath(path, requestBody),
    issue: message.toLowerCase()
  }));
};

type TPermissionConditions = Record<
  string,
  string | { [K in PermissionConditionOperators]: string | string[] }
>;

export const getPermissionConditions = (conditions: unknown, keyPrefix: string) => {
  const fields = Object.keys((conditions as TPermissionConditions) || {});

  return fields.flatMap((field, fieldIndex) => {
    const operators = (conditions as TPermissionConditions)[field];
    const formattedFieldName = camelCaseToSpaces(field).toLowerCase();

    if (typeof operators === "string") {
      return [
        {
          key: `${keyPrefix}-${fieldIndex + 1}`,
          field: formattedFieldName,
          operator: "equal to",
          value: operators
        }
      ];
    }

    return Object.keys(operators).map((operator, operatorIndex) => ({
      key: `${keyPrefix}-${fieldIndex + 1}-${operatorIndex + 1}`,
      field: formattedFieldName,
      operator: formatedConditionsOperatorNames[operator as PermissionConditionOperators],
      value: operators[operator as PermissionConditionOperators].toString()
    }));
  });
};

export type TPermissionCondition = ReturnType<typeof getPermissionConditions>[number];

export const getForbiddenRules = (details: TForbiddenErrorDetailsProps["details"]) =>
  details.map((el, index) => {
    const key = `Forbidden-error-details-${index + 1}`;
    return {
      key,
      inverted: Boolean(el.inverted),
      actions: (Array.isArray(el.action) ? el.action : [el.action]).map((action) =>
        action.toString()
      ),
      subject: el.subject.toString(),
      hasConditions: Boolean(Object.keys(el.conditions || {}).length),
      conditions: getPermissionConditions(el.conditions, key)
    };
  });

export const getMissingPermissions = (
  missingPermissions: TMissingPermissionsDetailsProps["missingPermissions"]
) =>
  missingPermissions.map((el, index) => {
    const key = `Permission-boundary-details-${index + 1}`;
    return {
      key,
      action: el.action,
      subject: el.subject,
      hasConditions: Boolean(Object.keys(el.conditions || {}).length),
      conditions: getPermissionConditions(el.conditions, key)
    };
  });
