import { useState } from "react";
import { ComboboxFooterAction } from "@infisical/cipher/ui/combobox";
import { useRouterState } from "@tanstack/react-router";

import {
  OrgPermissionAppConnectionActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import {
  ProjectPermissionAppConnectionActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import type { AppConnection } from "@app/hooks/api/appConnections/enums";
import type { TAppConnection } from "@app/hooks/api/appConnections/types";
import type { ProjectType } from "@app/hooks/api/projects/types";

import { useOrgPermission, useProjectPermission } from "../access/permissions";
import { CONNECTION_PRESETS } from "../data/integrations/connection-presets";
import { AddConnectionSheet } from "../integrations/app-connection-dialogs";

export type ConnectionCreateRedirect = {
  /** Where a redirect method (OAuth, GitHub App install) comes back to. Defaults to this page. */
  returnTo?: string;
  /** Saves the calling flow's draft before a redirect method leaves the page. */
  beforeRedirect?: () => void;
};

type Options = {
  app: AppConnection | undefined;
  onCreated: (connection: TAppConnection) => void;
  /** Scopes the app's server options, such as the GitHub App a project type installs. */
  projectType?: ProjectType;
  /** Offer redirect methods. Without it they are left out, since the page is left mid-flow. */
  redirect?: ConnectionCreateRedirect;
};

const useCreateAction = (
  { app, onCreated, redirect, projectType }: Options,
  canCreate: boolean,
  projectId?: string
) => {
  const [open, setOpen] = useState(false);
  const [created, setCreated] = useState<TAppConnection[]>([]);
  const href = useRouterState({ select: (state) => state.location.href });
  const preset = app ? CONNECTION_PRESETS[app] : undefined;
  const hasMethod = Boolean(redirect || preset?.methods.some((method) => !method.redirect));
  if (!app || !preset || !hasMethod || !canCreate)
    return { footer: undefined, sheet: null, created };
  const label = `Create ${preset.name} connection`;
  return {
    footer: (
      <ComboboxFooterAction icon="plus" onClick={() => setOpen(true)}>
        {label}
      </ComboboxFooterAction>
    ),
    sheet: (
      <AddConnectionSheet
        key={app}
        open={open}
        onOpenChange={setOpen}
        app={app}
        projectId={projectId}
        projectType={projectType}
        returnTo={redirect ? (redirect.returnTo ?? href) : undefined}
        beforeRedirect={redirect?.beforeRedirect}
        onCreated={(connection) => {
          setCreated((current) => [...current, connection]);
          onCreated(connection);
        }}
      />
    ),
    /** Connections made here, for a picker whose list hasn't refetched them yet. */
    created
  };
};

/**
 * A picker footer action that opens the add connection sheet for app and hands the new
 * connection to onCreated, for the picker to select. Hidden without permission to create one.
 */
export const useConnectionCreateAction = (projectId: string, options: Options) => {
  const { permission } = useProjectPermission(projectId);
  return useCreateAction(
    options,
    permission.can(
      ProjectPermissionAppConnectionActions.Create,
      ProjectPermissionSub.AppConnections
    ),
    projectId
  );
};

/** useConnectionCreateAction for organization connections. */
export const useOrgConnectionCreateAction = (options: Options) => {
  const { permission } = useOrgPermission();
  return useCreateAction(
    options,
    permission.can(OrgPermissionAppConnectionActions.Create, OrgPermissionSubjects.AppConnections)
  );
};
