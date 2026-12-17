import { dismissNotification } from "@app/components/notifications";
import { Badge } from "@app/components/v3/generic/Badge";
import { Button } from "@app/components/v3/generic/Button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger
} from "@app/components/v3/generic/Dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from "@app/components/v3/generic/Table";
import {
  formatedConditionsOperatorNames,
  PermissionConditionOperators
} from "@app/context/ProjectPermissionContext/types";
import { ApiErrorTypes, TApiErrors } from "@app/hooks/api/types";
import { formatValidationErrorPath } from "@app/lib/fn/permission";
import { camelCaseToSpaces } from "@app/lib/fn/string";

type TToastIdRef = { current: string | number | undefined };

export function ValidationErrorDetails({
  serverResponse,
  requestBody,
  toastIdRef
}: {
  serverResponse: TApiErrors;
  requestBody?: Record<string, unknown> | null;
  toastIdRef: { current: string | number | undefined };
}) {
  if (
    serverResponse.error !== ApiErrorTypes.ValidationError ||
    !Array.isArray(serverResponse.message)
  ) {
    return null;
  }

  return (
    <Dialog
      defaultOpen
      onOpenChange={(open) => {
        // The modal auto-opens inside the toast, whose overlay keeps sonner's dismiss timer
        // paused while open. Dismiss the toast on close so it does not linger afterwards.
        if (!open && toastIdRef.current !== undefined) {
          dismissNotification(toastIdRef.current);
        }
      }}
    >
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Validation Error Details</DialogTitle>
          <DialogDescription>These fields did not pass validation.</DialogDescription>
        </DialogHeader>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Field</TableHead>
              <TableHead>Issue</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {serverResponse.message?.map(({ message, path }) => (
              <TableRow key={path.join(".")}>
                <TableCell className="whitespace-normal">
                  {formatValidationErrorPath(path, requestBody)}
                </TableCell>
                <TableCell className="whitespace-normal">{message.toLowerCase()}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </DialogContent>
    </Dialog>
  );
}

type TPermissionConditions = Record<
  string,
  string | { [K in PermissionConditionOperators]: string | string[] }
>;

function PermissionConditionsList({
  conditions,
  keyPrefix
}: {
  conditions?: unknown;
  keyPrefix: string;
}) {
  const fields = Object.keys((conditions as TPermissionConditions) || {});
  if (!fields.length) return null;

  return (
    <ul className="mt-2 flex list-disc flex-col gap-1.5 pl-5 marker:text-muted">
      {fields.flatMap((field, fieldIndex) => {
        const operators = (conditions as TPermissionConditions)[field];
        const formattedFieldName = camelCaseToSpaces(field).toLowerCase();

        if (typeof operators === "string") {
          return (
            <li key={`${keyPrefix}-${fieldIndex + 1}`}>
              <span className="font-medium capitalize">{formattedFieldName}</span>{" "}
              <span className="text-muted">equal to</span>{" "}
              <Badge variant="neutral">{operators}</Badge>
            </li>
          );
        }

        return Object.keys(operators).map((operator, operatorIndex) => (
          <li key={`${keyPrefix}-${fieldIndex + 1}-${operatorIndex + 1}`}>
            <span className="font-medium capitalize">{formattedFieldName}</span>{" "}
            <span className="text-muted">
              {formatedConditionsOperatorNames[operator as PermissionConditionOperators]}
            </span>{" "}
            <Badge variant="neutral">
              {operators[operator as PermissionConditionOperators].toString()}
            </Badge>
          </li>
        ));
      })}
    </ul>
  );
}

type TForbiddenError = Extract<TApiErrors, { error: ApiErrorTypes.ForbiddenError }>;

export const ForbiddenErrorDetails = ({
  details,
  toastIdRef
}: {
  details: NonNullable<TForbiddenError["details"]>;
  toastIdRef: TToastIdRef;
}) => (
  <Dialog
    onOpenChange={(open) => {
      // The dialog renders inside the toast; its overlay pins sonner's dismiss timer
      // while open. Dismiss the toast on close so it does not linger afterwards.
      if (!open && toastIdRef.current !== undefined) {
        dismissNotification(toastIdRef.current);
      }
    }}
  >
    <DialogTrigger asChild>
      <Button variant="outline" size="xs">
        Show more
      </Button>
    </DialogTrigger>
    <DialogContent className="sm:max-w-2xl">
      <DialogHeader>
        <DialogTitle>Validation Rules</DialogTitle>
        <DialogDescription>Please review the allowed rules below.</DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-2">
        {details.map((el, index) => {
          const hasConditions = Boolean(Object.keys(el.conditions || {}).length);
          const actions = Array.isArray(el.action) ? el.action : [el.action];
          return (
            <div
              key={`Forbidden-error-details-${index + 1}`}
              className="rounded-md border border-border bg-card p-4 text-sm"
            >
              <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                <span>{el.inverted ? "Cannot" : "Can"}</span>
                {actions.map((action, actionIndex) => (
                  <Badge
                    key={`Forbidden-error-details-${index + 1}-action-${actionIndex + 1}`}
                    variant={el.inverted ? "danger" : "success"}
                  >
                    {action.toString()}
                  </Badge>
                ))}
                <span>{el.subject.toString()}</span>
                {hasConditions && <span className="text-muted">with conditions:</span>}
              </div>
              <PermissionConditionsList
                conditions={el.conditions}
                keyPrefix={`Forbidden-error-details-${index + 1}`}
              />
            </div>
          );
        })}
      </div>
    </DialogContent>
  </Dialog>
);

type TPermissionBoundaryError = Extract<
  TApiErrors,
  { error: ApiErrorTypes.PermissionBoundaryError }
>;

export const MissingPermissionsDetails = ({
  missingPermissions,
  toastIdRef
}: {
  missingPermissions: NonNullable<TPermissionBoundaryError["details"]>["missingPermissions"];
  toastIdRef: TToastIdRef;
}) => (
  <Dialog
    onOpenChange={(open) => {
      if (!open && toastIdRef.current !== undefined) {
        dismissNotification(toastIdRef.current);
      }
    }}
  >
    <DialogTrigger asChild>
      <Button variant="outline" size="xs">
        Show more
      </Button>
    </DialogTrigger>
    <DialogContent className="sm:max-w-2xl">
      <DialogHeader>
        <DialogTitle>Missing Permissions</DialogTitle>
        <DialogDescription>
          Your role needs the permissions below to perform this action.
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-2">
        {missingPermissions.map((el, index) => (
          <div
            key={`Permission-boundary-details-${index + 1}`}
            className="rounded-md border border-border bg-card p-4 text-sm"
          >
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
              <span>Can</span>
              <Badge variant="danger">{el.action}</Badge>
              <span>{el.subject}</span>
              {Boolean(Object.keys(el.conditions || {}).length) && (
                <span className="text-muted">with conditions:</span>
              )}
            </div>
            <PermissionConditionsList
              conditions={el.conditions}
              keyPrefix={`Permission-boundary-details-${index + 1}`}
            />
          </div>
        ))}
      </div>
    </DialogContent>
  </Dialog>
);
