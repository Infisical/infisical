import { AccessRestrictedNotice, type TAccessRestrictedRequirement } from "@app/components/v3";

type Props = {
  containerClassName?: string;
  missing?: readonly TAccessRestrictedRequirement[];
};

export const PermissionDeniedBanner = ({ containerClassName, missing }: Props) => {
  return <AccessRestrictedNotice className={containerClassName} missing={missing} />;
};
