import { Copy } from "lucide-react";

import { copyToClipboardOrNotify, createNotification } from "@app/components/notifications";
import { DropdownMenuItem } from "@app/components/v3";

export const CopyIdMenuItem = ({ id }: { id: string }) => (
  <DropdownMenuItem
    onClick={async () => {
      if (!(await copyToClipboardOrNotify(id))) return;
      createNotification({ type: "success", text: "ID copied to clipboard" });
    }}
  >
    <Copy />
    Copy ID
  </DropdownMenuItem>
);
