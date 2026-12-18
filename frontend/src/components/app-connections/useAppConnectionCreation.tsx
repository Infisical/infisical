import { ComponentProps, ReactNode, useEffect, useRef, useState } from "react";
import { ChevronRightIcon } from "lucide-react";

import {
  Button,
  ComboboxDialogCreationConfig,
  DialogFooter,
  DiscardChangesAlertDialog,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle
} from "@app/components/v3";
import { ProviderIcon } from "@app/components/v3/platform/ProviderIcon";
import {
  OrgPermissionSubjects,
  ProjectPermissionSub,
  useOrgPermission,
  useProject,
  useProjectPermission
} from "@app/context";
import { OrgPermissionAppConnectionActions } from "@app/context/OrgPermissionContext/types";
import { ProjectPermissionAppConnectionActions } from "@app/context/ProjectPermissionContext/types";
import { APP_CONNECTION_MAP, isFederatedAppConnection } from "@app/helpers/appConnections";
import { useDiscardChangesGuard } from "@app/hooks";
import { TAppConnection } from "@app/hooks/api/appConnections";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { AppConnectionForm } from "@app/pages/organization/AppConnections/AppConnectionsPage/components/AppConnectionForm";

type Props = {
  apps: AppConnection[];
  onCreated: (connection: TAppConnection) => void;
  onOpen?: VoidFunction;
  onClose?: VoidFunction;
};

const CreationLifecycle = ({
  onOpen,
  onClose,
  children
}: {
  onOpen: VoidFunction;
  onClose: VoidFunction;
  children: ReactNode;
}) => {
  const callbacksRef = useRef({ onOpen, onClose });
  callbacksRef.current = { onOpen, onClose };

  useEffect(() => {
    callbacksRef.current.onOpen();
    return () => callbacksRef.current.onClose();
  }, []);

  return children;
};

const useAppConnectionCreationDialog = <TOption,>({
  apps,
  onCreated,
  onOpen,
  onClose,
  canCreate,
  formProps
}: Props & {
  canCreate: boolean;
  formProps: Pick<ComponentProps<typeof AppConnectionForm>, "projectId" | "projectType">;
}): ComboboxDialogCreationConfig<TOption> | undefined => {
  const [selectedApp, setSelectedApp] = useState<AppConnection | null>(null);
  const [isDirty, setIsDirty] = useState(false);
  const [isPending, setIsPending] = useState(false);
  // A federated connection stays in the dialog after create and is selected only once it verifies: the provider
  // can only trust it once it exists, and selecting it earlier runs lookups (such as GCP project discovery) that
  // fail until then and are not refetched
  const [createdConnection, setCreatedConnection] = useState<TAppConnection | null>(null);
  const cancelRef = useRef<VoidFunction>(() => {});
  const attemptRef = useRef(0);

  const { confirmDiscard, isDiscardDialogOpen, requestDiscard, setIsDiscardDialogOpen } =
    useDiscardChangesGuard({
      isDirty,
      onDiscard: () => {
        attemptRef.current += 1;
        setIsDirty(false);
        setCreatedConnection(null);
        cancelRef.current();
      }
    });

  const requestCancel = (cancel: VoidFunction) => {
    cancelRef.current = cancel;
    requestDiscard();
  };

  if (!apps.length || !canCreate) return undefined;

  const app = apps.length === 1 ? apps[0] : selectedApp;
  const label =
    apps.length === 1
      ? `Create ${APP_CONNECTION_MAP[apps[0]].name} Connection`
      : "Create Connection";
  const attempt = attemptRef.current;

  return {
    mode: "dialog",
    title: app ? `Create ${APP_CONNECTION_MAP[app].name} Connection` : label,
    description: app
      ? "The new connection is selected once it is created."
      : "Choose the type of connection to create.",
    emptyLabel: label,
    formatLabel: () => label,
    isPending,
    onDismiss: requestCancel,
    renderForm: ({ complete, cancel }) => (
      <CreationLifecycle
        onOpen={() => onOpen?.()}
        onClose={() => {
          setSelectedApp(null);
          setIsDirty(false);
          setCreatedConnection(null);
          onClose?.();
        }}
      >
        {createdConnection && (
          <AppConnectionForm
            appConnection={createdConnection}
            isNewConnection
            layout="dialog"
            onDirtyChange={setIsDirty}
            onPendingChange={setIsPending}
            onComplete={(connection) => {
              if (attempt !== attemptRef.current) return;
              setCreatedConnection(null);
              onCreated(connection);
              complete();
            }}
            onCancel={() => requestCancel(cancel)}
          />
        )}
        {!createdConnection && app && (
          <AppConnectionForm
            key={app}
            app={app}
            layout="dialog"
            {...formProps}
            onDirtyChange={setIsDirty}
            onPendingChange={setIsPending}
            onComplete={(connection) => {
              if (attempt !== attemptRef.current) return;
              setIsDirty(false);
              setIsDiscardDialogOpen(false);
              if (isFederatedAppConnection(connection)) {
                setCreatedConnection(connection);
                return;
              }
              onCreated(connection);
              complete();
            }}
            onCancel={() => requestCancel(cancel)}
          />
        )}
        {!createdConnection && !app && (
          <>
            <ItemGroup>
              {apps.map((option) => {
                const { name, image, description } = APP_CONNECTION_MAP[option];
                return (
                  <Item
                    key={option}
                    asChild
                    variant="outline"
                    className="cursor-pointer text-left hover:bg-foreground/5"
                  >
                    <button type="button" onClick={() => setSelectedApp(option)}>
                      <ItemMedia>
                        <ProviderIcon
                          icon={image}
                          alt={`${name} logo`}
                          className="size-6 object-contain"
                        />
                      </ItemMedia>
                      <ItemContent>
                        <ItemTitle>{name}</ItemTitle>
                        {description && <ItemDescription>{description}</ItemDescription>}
                      </ItemContent>
                      <ItemActions>
                        <ChevronRightIcon className="size-4 text-muted" />
                      </ItemActions>
                    </button>
                  </Item>
                );
              })}
            </ItemGroup>
            <DialogFooter>
              <Button variant="ghost" onClick={() => requestCancel(cancel)}>
                Cancel
              </Button>
            </DialogFooter>
          </>
        )}
        <DiscardChangesAlertDialog
          open={isDiscardDialogOpen}
          onOpenChange={setIsDiscardDialogOpen}
          onDiscard={confirmDiscard}
          title="Discard Connection Setup?"
          description="Your progress configuring this connection will be lost."
        />
      </CreationLifecycle>
    )
  };
};

export const useAppConnectionCreation = <TOption,>(props: Props) => {
  const { currentProject } = useProject();
  const { permission } = useProjectPermission();
  return useAppConnectionCreationDialog<TOption>({
    ...props,
    canCreate: permission.can(
      ProjectPermissionAppConnectionActions.Create,
      ProjectPermissionSub.AppConnections
    ),
    formProps: { projectId: currentProject.id, projectType: currentProject.type }
  });
};

export const useOrgAppConnectionCreation = <TOption,>(props: Props) => {
  const { permission } = useOrgPermission();
  return useAppConnectionCreationDialog<TOption>({
    ...props,
    canCreate: permission.can(
      OrgPermissionAppConnectionActions.Create,
      OrgPermissionSubjects.AppConnections
    ),
    formProps: {}
  });
};
