import type { ReactNode } from "react";
import { Button } from "@infisical/cipher/ui/button";
import { Inline } from "@infisical/cipher/ui/layout";
import { Meta } from "@infisical/cipher/ui/text";

export const showingStatus = (shown: number, total: number, noun: string, hasMore = false) =>
  `Showing ${shown.toLocaleString()} of ${total.toLocaleString()}${hasMore ? "+" : ""} ${noun}`;

// Stand-in: Cipher's quiet show more footer lives inside DataTable only, so Lists and other
// non-table collections compose the same count and Show more here until Cipher ships one for them.
export const ShowMoreFooter = ({
  status,
  label = "Show more",
  loading,
  onShowMore,
  onShowFewer
}: {
  status?: ReactNode;
  label?: string;
  loading?: boolean;
  onShowMore?: () => void;
  onShowFewer?: () => void;
}) => (
  <Inline gap={12} align="center" justify="between" wrap={false} style={{ width: "100%" }}>
    <Meta mono={false}>{status}</Meta>
    {(onShowFewer || onShowMore) && (
      <Inline gap={4} wrap={false}>
        {onShowFewer && (
          <Button variant="ghost" onClick={onShowFewer}>
            Show fewer
          </Button>
        )}
        {onShowMore && (
          <Button variant="ghost" loading={loading} onClick={onShowMore}>
            {label}
          </Button>
        )}
      </Inline>
    )}
  </Inline>
);
