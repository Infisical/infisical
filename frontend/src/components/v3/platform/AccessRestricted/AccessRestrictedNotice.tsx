import { ReactNode } from "react";
import { LockIcon } from "lucide-react";

import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../../generic/Empty";
import { cn } from "../../utils";
import { MissingPermissions } from "./MissingPermissions";
import { accessRestrictedCopy, type TAccessRestrictedRequirement } from "./permissionRequirements";

const NONE: readonly TAccessRestrictedRequirement[] = [];

type Props = {
  missing?: readonly TAccessRestrictedRequirement[];
  title?: string;
  description?: ReactNode;
  className?: string;
};

/**
 * Section-level restriction notice: sits where the section's content would go while the rest of
 * the page stays usable. Page- and tab-level gates use AccessRestrictedDialog instead.
 */
export const AccessRestrictedNotice = ({
  missing = NONE,
  title,
  description,
  className
}: Props) => {
  const copy = accessRestrictedCopy(missing.length);
  return (
    <Empty className={cn("border", className)}>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <LockIcon />
        </EmptyMedia>
        <EmptyTitle>{title ?? copy.title}</EmptyTitle>
        <EmptyDescription>{description ?? copy.body}</EmptyDescription>
      </EmptyHeader>
      {missing.length > 0 && <MissingPermissions missing={missing} className="max-w-md" />}
    </Empty>
  );
};
