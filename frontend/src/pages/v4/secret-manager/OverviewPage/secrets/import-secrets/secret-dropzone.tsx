import { type DragEvent, type ReactNode, useRef, useState } from "react";
import { Card } from "@infisical/cipher/ui/card";
import { EmptyState } from "@infisical/cipher/ui/empty";

import styles from "./import-secrets.module.css";

const isFileDrag = (event: DragEvent<HTMLElement>) =>
  Array.from(event.dataTransfer?.types ?? []).includes("Files");

// React bubbles drag events out of portals, so a drag over an open sheet or dialog reaches this
// handler too. Only count events whose DOM target sits inside the drop zone itself.
const isInside = (event: DragEvent<HTMLElement>) =>
  event.currentTarget.contains(event.target as Node);

export function useSecretFileDrop({
  disabledReason,
  onFile
}: {
  disabledReason?: string;
  onFile: (file: File) => void;
}) {
  const [isDragActive, setIsDragActive] = useState(false);
  // dragenter and dragleave fire for every child crossed, so track depth instead of toggling.
  const depth = useRef(0);
  const reset = () => {
    depth.current = 0;
    setIsDragActive(false);
  };
  const handlers = {
    onDragEnter: (event: DragEvent<HTMLElement>) => {
      if (!isFileDrag(event) || !isInside(event)) return;
      event.preventDefault();
      depth.current += 1;
      setIsDragActive(true);
    },
    onDragOver: (event: DragEvent<HTMLElement>) => {
      if (!isFileDrag(event) || !isInside(event)) return;
      event.preventDefault();
      const { dataTransfer } = event;
      dataTransfer.dropEffect = disabledReason ? "none" : "copy";
    },
    onDragLeave: (event: DragEvent<HTMLElement>) => {
      if (!isFileDrag(event) || !isInside(event)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (!depth.current) setIsDragActive(false);
    },
    onDrop: (event: DragEvent<HTMLElement>) => {
      if (!isFileDrag(event) || !isInside(event)) return;
      event.preventDefault();
      reset();
      const file = event.dataTransfer.files[0];
      if (file && !disabledReason) onFile(file);
    }
  };
  return { isDragActive, handlers };
}

export function SecretDropOverlay({
  isDragActive,
  disabledReason
}: {
  isDragActive: boolean;
  disabledReason?: string;
}): ReactNode {
  if (!isDragActive) return null;
  return (
    <div className={styles.dropOverlay} data-blocked={disabledReason ? true : undefined}>
      <div className={styles.dropOverlayCard}>
        <Card>
          {disabledReason ? (
            <EmptyState
              icon="lock"
              title="Can't upload secrets here"
              description={disabledReason}
            />
          ) : (
            <EmptyState
              icon="upload"
              title="Drop to upload secrets"
              description=".env, .json, .yml, .csv, .pfx, .pem, or .crt"
            />
          )}
        </Card>
      </div>
    </div>
  );
}
