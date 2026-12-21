import {
  useCertManagerAdminAccess,
  useHasProjectApprovalPolicies,
  useHasProjectCertificateSyncs
} from "../cert-manager/components/certificate";

export const adminOnlyPkiPages = [
  "authorities",
  "policies",
  "profiles",
  "approval-policies",
  "access",
  "audit",
  "settings"
];

export const usePkiNav = (orgId: string, enabled: boolean) => {
  const hasCertificateSyncs = useHasProjectCertificateSyncs(orgId, enabled);
  const certManagerAdmin = useCertManagerAdminAccess(orgId, enabled);
  const hasLegacyApprovalPolicies = useHasProjectApprovalPolicies(
    orgId,
    enabled && !certManagerAdmin.isPending && !certManagerAdmin.denied
  );
  const hidden = [
    ...(hasCertificateSyncs ? [] : ["syncs"]),
    ...(hasLegacyApprovalPolicies ? [] : ["approval-policies"]),
    ...(certManagerAdmin.denied
      ? ["dashboard", "inventory", "discovery", ...adminOnlyPkiPages]
      : [])
  ];
  return { hidden, certManagerAdmin };
};
