import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { ExternalLinkIcon } from "lucide-react";

import { Button } from "@app/components/v3/generic/Button";
import { Popover, PopoverContent, PopoverTrigger } from "@app/components/v3/generic/Popover";
import {
  OrgPermissionActions,
  OrgPermissionSubjects,
  useOrganization,
  useOrgPermission
} from "@app/context";

type Props = {
  hasNoAccess?: boolean;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
};

export function AiSetupPopover({ hasNoAccess, isOpen, onOpenChange, children }: Props) {
  const { currentOrg } = useOrganization();
  const { permission } = useOrgPermission();
  const canEditSettings =
    !hasNoAccess && permission.can(OrgPermissionActions.Edit, OrgPermissionSubjects.Settings);

  return (
    <Popover open={isOpen} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent align="start" className="flex w-80 flex-col gap-2">
        <p className="text-sm font-medium text-foreground">Write SQL with AI</p>
        <p className="text-xs text-muted">
          Describe a query, and your organization&apos;s AI model writes it in the editor.
          {hasNoAccess &&
            " You don't have access to your organization's AI connection. Ask an organization admin for access."}
          {!hasNoAccess &&
            (canEditSettings
              ? " Set up a model in Organization Settings, then reopen this session."
              : " Ask an organization admin to set up an AI model in Organization Settings.")}
        </p>
        {canEditSettings && (
          <Button size="xs" variant="outline" className="mt-1 gap-1.5" asChild>
            <Link
              to="/organizations/$orgId/settings"
              params={{ orgId: currentOrg.id }}
              target="_blank"
              rel="noopener noreferrer"
            >
              Set Up AI Model
              <ExternalLinkIcon className="size-3" />
            </Link>
          </Button>
        )}
      </PopoverContent>
    </Popover>
  );
}
