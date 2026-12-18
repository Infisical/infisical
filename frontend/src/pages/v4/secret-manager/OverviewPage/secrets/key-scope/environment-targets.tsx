import type { ReactNode } from "react";
import { Badge } from "@infisical/cipher/ui/badge";
import { Checkbox } from "@infisical/cipher/ui/checkbox";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from "@infisical/cipher/ui/table";
import { Tooltip } from "@infisical/cipher/ui/tooltip";
import { ClockIcon } from "lucide-react";

import { useV4Adapter } from "../../../../data/adapters";
import { eligibleTargets, type KeyTarget } from "./targets";

import styles from "./key-scope.module.css";

function ReviewBadge({
  projectId,
  environment,
  path
}: {
  projectId: string;
  environment: string;
  path: string;
}) {
  const policy = useV4Adapter("approvalPolicies").useFolderChangePolicy({
    projectId,
    environment,
    secretPath: path,
    enabled: true
  });
  if (!policy.data) return null;
  return (
    <Badge
      tone="soft"
      size="sm"
      icon={ClockIcon}
      reason="A change policy covers this folder, so the change may open a change request instead of applying."
    >
      <span className={styles.reviewLabel}>Needs review</span>
    </Badge>
  );
}

export function KeyEnvironmentTargets({
  name,
  projectId,
  path,
  targets,
  value,
  details,
  detailLabel,
  showReview = true,
  onChange
}: {
  name: string;
  projectId: string;
  path: string;
  targets: readonly KeyTarget[];
  value: readonly string[];
  details?: Record<string, ReactNode>;
  detailLabel?: string;
  showReview?: boolean;
  onChange: (value: string[]) => void;
}) {
  const eligible = eligibleTargets(targets);
  const requested = new Set(value);
  const chosen = new Set(eligible.filter((environment) => requested.has(environment)));
  const toggle = (environment: string, checked: boolean) =>
    onChange(eligible.filter((entry) => (entry === environment ? checked : chosen.has(entry))));
  const allLabel = `Select ${name} in every available environment`;
  return (
    <div className={styles.targets} data-scroll-fade="y">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead selection pin="start">
              {eligible.length ? (
                <Checkbox
                  aria-label={allLabel}
                  checked={chosen.size === eligible.length}
                  indeterminate={chosen.size > 0 && chosen.size < eligible.length}
                  onCheckedChange={(checked) => onChange(checked === true ? eligible : [])}
                />
              ) : (
                <Tooltip content="No environment can take this change">
                  <span className={styles.checkSlot}>
                    <Checkbox aria-label={allLabel} disabled checked={false} />
                  </span>
                </Tooltip>
              )}
            </TableHead>
            <TableHead>Environment</TableHead>
            {details && <TableHead>{detailLabel}</TableHead>}
            <TableHead className={styles.stateHead}>
              <span className="sr-only">Status</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {[...targets]
            .sort((a, b) => Number(Boolean(a.block)) - Number(Boolean(b.block)))
            .map(({ environment, secret, block }) => {
              const label = `${name} in ${environment.label}`;
              const checkbox = (
                <Checkbox
                  aria-label={label}
                  disabled={Boolean(block)}
                  checked={!block && chosen.has(environment.value)}
                  onCheckedChange={(checked) => toggle(environment.value, checked === true)}
                />
              );
              return (
                <TableRow key={environment.value} data-blocked={block ? "" : undefined}>
                  <TableCell selection pin="start">
                    {block ? (
                      <Tooltip content={block}>
                        <span className={styles.checkSlot}>{checkbox}</span>
                      </Tooltip>
                    ) : (
                      checkbox
                    )}
                  </TableCell>
                  <TableCell className={details ? styles.environment : styles.environmentWide}>
                    {details || !block ? (
                      <span className={styles.truncate} title={environment.label}>
                        {environment.label}
                      </span>
                    ) : (
                      <span className={styles.labelLine}>
                        <span className={styles.truncate} title={environment.label}>
                          {environment.label}
                        </span>
                        <span className={`${styles.truncate} ${styles.muted}`} title={block}>
                          {block}
                        </span>
                      </span>
                    )}
                  </TableCell>
                  {details && (
                    <TableCell className={styles.detail}>
                      {secret && !block ? (
                        details[environment.value]
                      ) : (
                        <span className={styles.muted}>{block}</span>
                      )}
                    </TableCell>
                  )}
                  <TableCell className={styles.state}>
                    {!block && showReview && (
                      <ReviewBadge
                        projectId={projectId}
                        environment={environment.value}
                        path={path}
                      />
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
        </TableBody>
      </Table>
    </div>
  );
}
