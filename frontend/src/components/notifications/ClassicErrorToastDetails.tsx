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
  dismissToastOnClose,
  getForbiddenRules,
  getMissingPermissions,
  getValidationIssues,
  TErrorToastDetailsRenderers,
  TForbiddenErrorDetailsProps,
  TMissingPermissionsDetailsProps,
  TPermissionCondition,
  TValidationErrorDetailsProps
} from "./errorToastDetailsModel";

const ValidationErrorDetails = ({
  serverResponse,
  requestBody,
  toastIdRef
}: TValidationErrorDetailsProps) => {
  const issues = getValidationIssues({ serverResponse, requestBody });
  if (!issues) return null;

  return (
    <Dialog defaultOpen onOpenChange={dismissToastOnClose(toastIdRef)}>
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
            {issues.map(({ key, field, issue }) => (
              <TableRow key={key}>
                <TableCell className="whitespace-normal">{field}</TableCell>
                <TableCell className="whitespace-normal">{issue}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </DialogContent>
    </Dialog>
  );
};

const PermissionConditionsList = ({
  hasConditions,
  conditions
}: {
  hasConditions: boolean;
  conditions: TPermissionCondition[];
}) => {
  if (!hasConditions) return null;

  return (
    <ul className="mt-2 flex list-disc flex-col gap-1.5 pl-5 marker:text-muted">
      {conditions.map(({ key, field, operator, value }) => (
        <li key={key}>
          <span className="font-medium capitalize">{field}</span>{" "}
          <span className="text-muted">{operator}</span> <Badge variant="neutral">{value}</Badge>
        </li>
      ))}
    </ul>
  );
};

const ForbiddenErrorDetails = ({ details, toastIdRef }: TForbiddenErrorDetailsProps) => (
  <Dialog onOpenChange={dismissToastOnClose(toastIdRef)}>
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
        {getForbiddenRules(details).map((rule) => (
          <div key={rule.key} className="rounded-md border border-border bg-card p-4 text-sm">
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
              <span>{rule.inverted ? "Cannot" : "Can"}</span>
              {rule.actions.map((action, actionIndex) => (
                <Badge
                  key={`${rule.key}-action-${actionIndex + 1}`}
                  variant={rule.inverted ? "danger" : "success"}
                >
                  {action}
                </Badge>
              ))}
              <span>{rule.subject}</span>
              {rule.hasConditions && <span className="text-muted">with conditions:</span>}
            </div>
            <PermissionConditionsList
              hasConditions={rule.hasConditions}
              conditions={rule.conditions}
            />
          </div>
        ))}
      </div>
    </DialogContent>
  </Dialog>
);

const MissingPermissionsDetails = ({
  missingPermissions,
  toastIdRef
}: TMissingPermissionsDetailsProps) => (
  <Dialog onOpenChange={dismissToastOnClose(toastIdRef)}>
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
        {getMissingPermissions(missingPermissions).map((permission) => (
          <div key={permission.key} className="rounded-md border border-border bg-card p-4 text-sm">
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
              <span>Can</span>
              <Badge variant="danger">{permission.action}</Badge>
              <span>{permission.subject}</span>
              {permission.hasConditions && <span className="text-muted">with conditions:</span>}
            </div>
            <PermissionConditionsList
              hasConditions={permission.hasConditions}
              conditions={permission.conditions}
            />
          </div>
        ))}
      </div>
    </DialogContent>
  </Dialog>
);

export const classicErrorToastDetails: TErrorToastDetailsRenderers = {
  ValidationErrorDetails,
  ForbiddenErrorDetails,
  MissingPermissionsDetails
};
