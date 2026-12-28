import type { ReactNode } from "react";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Card, CardContent } from "@infisical/cipher/ui/card";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger
} from "@infisical/cipher/ui/dialog";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from "@infisical/cipher/ui/table";
import { Meta, SmallText, Text } from "@infisical/cipher/ui/text";

import {
  dismissToastOnClose,
  getForbiddenRules,
  getMissingPermissions,
  getValidationIssues,
  type TErrorToastDetailsRenderers,
  type TForbiddenErrorDetailsProps,
  type TMissingPermissionsDetailsProps,
  type TPermissionCondition,
  type TToastIdRef,
  type TValidationErrorDetailsProps
} from "@app/components/notifications/errorToastDetailsModel";

const ValidationErrorDetails = ({
  serverResponse,
  requestBody,
  toastIdRef
}: TValidationErrorDetailsProps) => {
  const issues = getValidationIssues({ serverResponse, requestBody });
  if (!issues) return null;

  return (
    <Dialog defaultOpen onOpenChange={dismissToastOnClose(toastIdRef)}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>Validation Error Details</DialogTitle>
          <DialogDescription>These fields did not pass validation.</DialogDescription>
        </DialogHeader>
        <DialogBody>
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
                  <TableCell>
                    <Text preWrap>{field}</Text>
                  </TableCell>
                  <TableCell>
                    <Text preWrap>{issue}</Text>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </DialogBody>
        <DialogFooter showCloseButton />
      </DialogContent>
    </Dialog>
  );
};

const ConditionList = ({ conditions }: { conditions: TPermissionCondition[] }) => (
  <Stack gap={4}>
    {conditions.map(({ key, field, operator, value }) => (
      <Inline key={key} gap={6} wrap>
        <Text>{field}</Text>
        <SmallText muted>{operator}</SmallText>
        <Meta mono>{value}</Meta>
      </Inline>
    ))}
  </Stack>
);

const RuleCard = ({
  verb,
  actions,
  subject,
  hasConditions,
  conditions
}: {
  verb: string;
  actions: { label: string; tone: "ok" | "bad" }[];
  subject: string;
  hasConditions: boolean;
  conditions: TPermissionCondition[];
}) => (
  <Card size="sm">
    <CardContent>
      <Stack gap={8}>
        <Inline gap={6} wrap>
          <Text>{verb}</Text>
          {actions.map(({ label, tone }, actionIndex) => (
            <Badge key={`${label}-${actionIndex + 1}`} tone={tone}>
              {label}
            </Badge>
          ))}
          <Text>{subject}</Text>
          {hasConditions && <SmallText muted>with conditions:</SmallText>}
        </Inline>
        {hasConditions && <ConditionList conditions={conditions} />}
      </Stack>
    </CardContent>
  </Card>
);

const DetailsDialog = ({
  toastIdRef,
  title,
  description,
  children
}: {
  toastIdRef: TToastIdRef;
  title: string;
  description: string;
  children: ReactNode;
}) => (
  <Dialog onOpenChange={dismissToastOnClose(toastIdRef)}>
    <DialogTrigger asChild>
      <Button variant="outline" size="xs">
        Show more
      </Button>
    </DialogTrigger>
    <DialogContent size="lg">
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      <DialogBody>
        <Stack gap={8}>{children}</Stack>
      </DialogBody>
      <DialogFooter showCloseButton />
    </DialogContent>
  </Dialog>
);

const ForbiddenErrorDetails = ({ details, toastIdRef }: TForbiddenErrorDetailsProps) => (
  <DetailsDialog
    toastIdRef={toastIdRef}
    title="Validation Rules"
    description="Please review the allowed rules below."
  >
    {getForbiddenRules(details).map((rule) => (
      <RuleCard
        key={rule.key}
        verb={rule.inverted ? "Cannot" : "Can"}
        actions={rule.actions.map((label) => ({ label, tone: rule.inverted ? "bad" : "ok" }))}
        subject={rule.subject}
        hasConditions={rule.hasConditions}
        conditions={rule.conditions}
      />
    ))}
  </DetailsDialog>
);

const MissingPermissionsDetails = ({
  missingPermissions,
  toastIdRef
}: TMissingPermissionsDetailsProps) => (
  <DetailsDialog
    toastIdRef={toastIdRef}
    title="Missing Permissions"
    description="Your role needs the permissions below to perform this action."
  >
    {getMissingPermissions(missingPermissions).map((permission) => (
      <RuleCard
        key={permission.key}
        verb="Can"
        actions={[{ label: permission.action, tone: "bad" }]}
        subject={permission.subject}
        hasConditions={permission.hasConditions}
        conditions={permission.conditions}
      />
    ))}
  </DetailsDialog>
);

export const v4ErrorToastDetails: TErrorToastDetailsRenderers = {
  ValidationErrorDetails,
  ForbiddenErrorDetails,
  MissingPermissionsDetails
};
