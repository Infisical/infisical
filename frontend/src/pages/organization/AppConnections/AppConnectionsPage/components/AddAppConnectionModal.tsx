import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronLeftIcon } from "lucide-react";

import {
  DiscardChangesAlertDialog,
  IconButton,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle
} from "@app/components/v3";
import { isFederatedAppConnection } from "@app/helpers/appConnections";
import { useDiscardChangesGuard } from "@app/hooks";
import { TAppConnection } from "@app/hooks/api/appConnections";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { ProjectType } from "@app/hooks/api/projects/types";

import { AppConnectionForm } from "./AppConnectionForm";
import { AppConnectionHeader } from "./AppConnectionHeader";
import { AppConnectionsSelect } from "./AppConnectionList";

type Props = {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  projectId?: string;
  projectType?: ProjectType;
  app?: AppConnection;
  apps?: AppConnection[];
  onComplete?: (appConnection: TAppConnection) => void;
};

export const AddAppConnectionModal = ({
  isOpen,
  onOpenChange,
  projectId,
  projectType,
  app,
  apps,
  onComplete
}: Props) => {
  // When `app` is preset (inline create from another flow, or an OAuth reopen) we skip the provider
  // select screen and go straight to that app's form. Otherwise the user picks a provider first.
  const [selectedApp, setSelectedApp] = useState<AppConnection | null>(app ?? null);
  const [createdConnection, setCreatedConnection] = useState<TAppConnection | null>(null);
  const [isDirty, setIsDirty] = useState(false);
  const discardActionRef = useRef<VoidFunction>(() => {});

  // Reset to the starting step whenever the sheet (re)opens: a preset `app` goes straight to its
  // form, otherwise the provider picker. Keyed on `isOpen` so reopening with an unchanged preset
  // `app` (inline create flows keep the modal mounted) still restores the form instead of falling
  // back to the picker.
  useEffect(() => {
    if (isOpen) {
      setSelectedApp(app ?? null);
      setCreatedConnection(null);
      setIsDirty(false);
    }
  }, [isOpen, app]);

  const closeSheet = useCallback(() => {
    setIsDirty(false);
    setSelectedApp(null);
    setCreatedConnection(null);
    onOpenChange(false);
  }, [onOpenChange]);

  const returnToAppSelect = useCallback(() => {
    setIsDirty(false);
    setSelectedApp(null);
  }, []);

  const { confirmDiscard, isDiscardDialogOpen, requestDiscard, setIsDiscardDialogOpen } =
    useDiscardChangesGuard({
      isDirty,
      onDiscard: () => discardActionRef.current()
    });

  const requestDiscardAction = (action: VoidFunction) => {
    discardActionRef.current = action;
    requestDiscard();
  };

  const handleComplete = (appConnection: TAppConnection) => {
    // The sheet stays open on a federated connection's credentials, which show the values to configure in the
    // provider and verify the setup on reconnect. Callers hear about it only once it verifies: they select it,
    // which starts lookups (such as GCP project discovery) that fail until the provider trusts it and are not
    // refetched afterwards.
    if (isFederatedAppConnection(appConnection)) {
      setIsDirty(false);
      setCreatedConnection(appConnection);
      return;
    }

    onComplete?.(appConnection);
    closeSheet();
  };

  const handleVerified = (appConnection: TAppConnection) => {
    onComplete?.(appConnection);
    closeSheet();
  };

  const handleSheetOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      requestDiscardAction(closeSheet);
      return;
    }
    onOpenChange(true);
  };

  // Only offer "back to select" when the user navigated here from the select screen (no preset app).
  const showBack = !app && Boolean(selectedApp) && !createdConnection;

  return (
    <>
      <Sheet open={isOpen} onOpenChange={handleSheetOpenChange}>
        <SheetContent className="flex h-full max-h-full flex-col gap-y-0 sm:max-w-2xl">
          <SheetHeader className="border-b">
            {selectedApp ? (
              <div className="flex items-center gap-2">
                {showBack && (
                  <IconButton
                    variant="ghost"
                    size="xs"
                    aria-label="Select another app"
                    onClick={() => requestDiscardAction(returnToAppSelect)}
                  >
                    <ChevronLeftIcon />
                  </IconButton>
                )}
                <SheetTitle>
                  <AppConnectionHeader app={selectedApp} isConnected={Boolean(createdConnection)} />
                </SheetTitle>
              </div>
            ) : (
              <>
                <SheetTitle>Add Connection</SheetTitle>
                <SheetDescription>Select a third-party app to connect to.</SheetDescription>
              </>
            )}
          </SheetHeader>
          {selectedApp ? (
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
              {createdConnection ? (
                <AppConnectionForm
                  appConnection={createdConnection}
                  isNewConnection
                  onComplete={handleVerified}
                  onCancel={() => requestDiscardAction(closeSheet)}
                  onDirtyChange={setIsDirty}
                />
              ) : (
                <AppConnectionForm
                  app={selectedApp}
                  projectId={projectId}
                  projectType={projectType}
                  onComplete={handleComplete}
                  onCancel={() => requestDiscardAction(closeSheet)}
                  onDirtyChange={setIsDirty}
                />
              )}
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-4">
              <AppConnectionsSelect
                onSelect={(nextApp) => {
                  setIsDirty(false);
                  setSelectedApp(nextApp);
                }}
                projectType={projectType}
                apps={apps}
              />
            </div>
          )}
        </SheetContent>
      </Sheet>

      <DiscardChangesAlertDialog
        open={isDiscardDialogOpen}
        onOpenChange={setIsDiscardDialogOpen}
        onDiscard={confirmDiscard}
        title="Discard Connection Setup?"
        description="Your progress configuring this connection will be lost."
      />
    </>
  );
};
