import { CheckIcon, CopyIcon, PencilIcon } from "lucide-react";

import { copyToClipboardOrNotify } from "@app/components/notifications";
import { ProjectPermissionCan } from "@app/components/permissions";
import { IconButton, Tooltip, TooltipContent, TooltipTrigger } from "@app/components/v3";
import { ProjectPermissionActions, ProjectPermissionSub } from "@app/context";
import { useTimedReset } from "@app/hooks";
import { useGetPkiCollectionById } from "@app/hooks/api";
import { UsePopUpState } from "@app/hooks/usePopUp";

type Props = {
  collectionId: string;
  handlePopUpOpen: (popUpName: keyof UsePopUpState<["pkiCollection"]>, data?: object) => void;
};

export const PkiCollectionDetailsSection = ({ collectionId, handlePopUpOpen }: Props) => {
  const [copyTextId, isCopyingId, setCopyTextId] = useTimedReset<string>({
    initialState: "Copy ID to clipboard"
  });

  const { data: pkiCollection } = useGetPkiCollectionById(collectionId);

  return pkiCollection ? (
    <div className="rounded-lg border border-border-control bg-surface-base p-4">
      <div className="flex items-center justify-between border-b border-border-emphasis pb-4">
        <h3 className="text-lg font-normal text-foreground">Collection Details</h3>
        <ProjectPermissionCan
          I={ProjectPermissionActions.Edit}
          a={ProjectPermissionSub.PkiCollections}
        >
          {(isAllowed) => {
            return (
              <Tooltip hoverable delayDuration={50}>
                <TooltipTrigger asChild>
                  <span className="inline-flex">
                    <IconButton
                      isDisabled={!isAllowed}
                      aria-label="Edit collection"
                      variant="ghost"
                      size="xs"
                      onClick={() =>
                        handlePopUpOpen("pkiCollection", {
                          collectionId
                        })
                      }
                    >
                      <PencilIcon />
                    </IconButton>
                  </span>
                </TooltipTrigger>
                <TooltipContent>Edit Collection</TooltipContent>
              </Tooltip>
            );
          }}
        </ProjectPermissionCan>
      </div>
      <div className="pt-4">
        <div className="mb-4">
          <p className="text-sm font-medium text-label">PKI Collection ID</p>
          <div className="group flex align-top">
            <p className="text-sm text-label">{pkiCollection.id}</p>
            <div className="opacity-0 transition-opacity duration-300 group-hover:opacity-100">
              <Tooltip hoverable delayDuration={50}>
                <TooltipTrigger asChild>
                  <IconButton
                    aria-label="Copy ID to clipboard"
                    variant="ghost"
                    size="xs"
                    className="ml-2"
                    onClick={async () => {
                      if (!(await copyToClipboardOrNotify(pkiCollection.id))) return;
                      setCopyTextId("Copied");
                    }}
                  >
                    {isCopyingId ? <CheckIcon /> : <CopyIcon />}
                  </IconButton>
                </TooltipTrigger>
                <TooltipContent>{copyTextId}</TooltipContent>
              </Tooltip>
            </div>
          </div>
        </div>
        <div className="mb-4">
          <p className="text-sm font-medium text-label">Name</p>
          <p className="text-sm text-label">{pkiCollection.name}</p>
        </div>
        <div>
          <p className="text-sm font-medium text-label">Description</p>
          <p className="text-sm text-label">{pkiCollection.description}</p>
        </div>
      </div>
    </div>
  ) : (
    <div />
  );
};
