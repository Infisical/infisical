import { CipherLink } from "@infisical/cipher/lib/link";
import { RowLink } from "@infisical/cipher/ui/row-link";
import { TableCell, TableRow } from "@infisical/cipher/ui/table";
import { Tooltip } from "@infisical/cipher/ui/tooltip";
import type { LinkOptions } from "@tanstack/react-router";

import { followRowLink } from "@app/helpers/rowLink";

import { v4Path } from "../../../links";
import { withoutDefaults } from "../../search-defaults";
import { useOverviewAnalytics } from "./overview-analytics";

import styles from "./overview.module.css";

const OVERVIEW_ROUTE = v4Path(
  "/organizations/$orgId/projects/secret-management/$projectId/overview"
);

export function ParentFolderRow({ path, colSpan }: { path: string; colSpan: number }) {
  const overviewAnalytics = useOverviewAnalytics();
  const segments = path.split("/").filter(Boolean);
  if (!segments.length) return null;
  const parentSegments = segments.slice(0, -1);
  const name = parentSegments.at(-1) ?? "Root";
  const link: LinkOptions = {
    from: OVERVIEW_ROUTE,
    to: ".",
    search: (previous) =>
      withoutDefaults(
        { ...previous, secretPath: `/${parentSegments.join("/")}`, search: "" },
        { secretPath: "/", search: "", environments: [] }
      )
  };
  const track = () =>
    overviewAnalytics.interaction({
      action: "folder-navigation",
      source: "row",
      resourceType: "folder"
    });
  return (
    <TableRow className={styles.row} onClick={followRowLink} onAuxClick={followRowLink}>
      <TableCell pin="start" selection divider={false}>
        <CipherLink
          link={link}
          data-current={false}
          tabIndex={-1}
          aria-hidden
          className={styles.parentGlyphLink}
          onClick={track}
        >
          <span className={styles.iconSlot}>
            <span className={styles.parentGlyph}>..</span>
          </span>
        </CipherLink>
      </TableCell>
      <TableCell
        pin="start"
        pinOffset="var(--cipher-size-row)"
        colSpan={colSpan - 1}
        className={styles.nameCell}
      >
        <div className={styles.nameLine}>
          <Tooltip content={`Up to ${name}`} align="start">
            <RowLink
              link={link}
              data-current={false}
              aria-label={`Up to ${name}`}
              className={styles.folderLink}
              onClick={track}
            >
              {name}
            </RowLink>
          </Tooltip>
        </div>
      </TableCell>
    </TableRow>
  );
}
