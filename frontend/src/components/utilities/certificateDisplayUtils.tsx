import { ReactNode } from "react";

import { Tooltip, TooltipContent, TooltipTrigger } from "@app/components/v3/generic/Tooltip";
import {
  type CertificateNameData,
  getCertificateDisplayName
} from "@app/helpers/certificateDisplay";

/**
 * Renders a certificate display name with optional tooltip for truncated names
 * @param cert - Certificate object with potential altNames/commonName fields
 * @param maxLength - Maximum length before truncating (default: 64)
 * @param fallback - Fallback text when no name is found (default: "—")
 * @param className - Optional CSS class for the display element
 * @param tooltipClassName - Optional CSS class for the tooltip (default: "max-w-lg")
 * @returns JSX element with certificate name and optional tooltip
 */
export const CertificateDisplayName = ({
  cert,
  maxLength = 64,
  fallback = "—",
  className = "truncate",
  tooltipClassName = "max-w-lg"
}: {
  cert: CertificateNameData;
  maxLength?: number;
  fallback?: string;
  className?: string;
  tooltipClassName?: string;
}): ReactNode => {
  const { originalDisplayName, displayName, isTruncated } = getCertificateDisplayName(
    cert,
    maxLength,
    fallback
  );

  if (isTruncated) {
    return (
      <Tooltip hoverable delayDuration={50}>
        <TooltipTrigger asChild>
          <div className={className}>{displayName}</div>
        </TooltipTrigger>
        <TooltipContent className={tooltipClassName}>{originalDisplayName}</TooltipContent>
      </Tooltip>
    );
  }

  return (
    <div className={className} title={originalDisplayName}>
      {displayName}
    </div>
  );
};
