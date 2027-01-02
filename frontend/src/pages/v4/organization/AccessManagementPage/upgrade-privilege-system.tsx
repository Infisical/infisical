import { useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { Button } from "@infisical/cipher/ui/button";
import { Checkbox } from "@infisical/cipher/ui/checkbox";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { Inset } from "@infisical/cipher/ui/inset";
import { Stack } from "@infisical/cipher/ui/layout";
import { Text } from "@infisical/cipher/ui/text";

import { OrgMembershipRole } from "@app/helpers/roles";

import { useOrgPermission } from "../../access/permissions";
import { failed, saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";

const DOCS = "https://infisical.com/docs/internals/permissions";

const CHECKS = [
  "I have reviewed project-level privileges and updated them if necessary",
  "I have reviewed organization-level privileges and updated them if necessary",
  "I have checked Terraform configurations and API integrations for compatibility with the new system",
  "I understand that this upgrade is permanent and cannot be reversed"
];

const DocLink = ({ path, children }: { path: string; children: string }) => (
  // v4-check-ignore hand-built-docs-link -- inline links on subject names inside an instructional sentence
  <a href={`${DOCS}/${path}`} target="_blank" rel="noreferrer">
    {children}
  </a>
);

const UpgradePrivilegeSystemDialog = ({
  onOpenChange
}: {
  onOpenChange: (open: boolean) => void;
}) => {
  const upgrade = useV4Adapter("access").useUpgradePrivilegeSystem();
  const { hasOrgRole } = useOrgPermission();
  const [step, setStep] = useState<"info" | "upgrade">("info");
  const [checked, setChecked] = useState<boolean[]>(() => CHECKS.map(() => false));
  const [pending, setPending] = useState(false);
  const isAdmin = hasOrgRole(OrgMembershipRole.Admin);
  const allChecked = checked.every(Boolean);

  const submit = async () => {
    setPending(true);
    try {
      await upgrade.mutateAsync();
      saved("Privilege system upgrade completed");
      onOpenChange(false);
    } catch (error) {
      failed("Failed to upgrade the privilege system", error);
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent pending={pending}>
        <DialogHeader>
          <DialogTitle>Privilege management system upgrade</DialogTitle>
        </DialogHeader>
        <DialogBody>
          {step === "info" ? (
            <Stack gap={12}>
              <Text>
                We&apos;ve developed an improved privilege management system that enhances how
                access controls work in your organization.
              </Text>
              <Inset hang>
                <Stack gap={12}>
                  <Text>
                    <strong>Current system:</strong> Users with higher privilege levels can modify
                    access for anyone below them. This rigid hierarchy makes it difficult to
                    implement precise access control policies, forcing you to either over-grant
                    permissions or create complex workarounds when specialized roles (like team
                    leads) need to manage their team&apos;s access without receiving broader
                    administrative powers.
                  </Text>
                  <Text>
                    <strong>New system:</strong> Users need explicit permission to modify specific
                    access levels, providing targeted control. After upgrading, you&apos;ll need to
                    grant the new &apos;Grant Privileges&apos; permission. At the organization
                    level, this is available for the{" "}
                    <DocLink path="organization-permissions#subject%3A-groups">Group</DocLink> and{" "}
                    <DocLink path="organization-permissions#subject%3A-identity">Identity</DocLink>{" "}
                    subjects while at the project level, this is available for the{" "}
                    <DocLink path="project-permissions#subject%3A-member">Member</DocLink>,{" "}
                    <DocLink path="project-permissions#subject%3A-groups">Group</DocLink>, and{" "}
                    <DocLink path="project-permissions#subject%3A-identity">Identity</DocLink>{" "}
                    subjects.
                  </Text>
                </Stack>
              </Inset>
            </Stack>
          ) : (
            <Stack gap={16}>
              <Text>
                Your existing access control workflows will continue to function. However, actions
                that involve modifying privileges or permissions will now use the new
                permission-based system, requiring users to have explicit permission to modify given
                resource.
              </Text>
              <Text>
                This upgrade affects operations like updating roles, managing group memberships, and
                modifying privileges across your organization and projects.
              </Text>
              <Alert tone="warn" title="This upgrade is permanent">
                Once upgraded, your organization cannot revert to the legacy privilege system.
                Please ensure you&apos;ve completed all preparations before proceeding.
              </Alert>
              <Stack gap={12}>
                <Text>
                  <strong>Required preparation checklist:</strong>
                </Text>
                {CHECKS.map((label, index) => (
                  <Checkbox
                    key={label}
                    label={label}
                    checked={checked[index]}
                    onChange={(next) =>
                      setChecked((current) =>
                        current.map((value, at) => (at === index ? next : value))
                      )
                    }
                  />
                ))}
              </Stack>
            </Stack>
          )}
        </DialogBody>
        <DialogFooter>
          {step === "info" ? (
            <>
              <Button variant="ghost" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button variant="primary" onClick={() => setStep("upgrade")}>
                Continue
              </Button>
            </>
          ) : (
            <>
              <Button variant="ghost" onClick={() => setStep("info")}>
                Back
              </Button>
              <Button
                variant="primary"
                loading={pending}
                disabledReason={
                  (!isAdmin && "Only organization admins can run this upgrade") ||
                  (!allChecked && "Confirm each statement first") ||
                  undefined
                }
                onClick={submit}
              >
                Upgrade
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

export const LegacyPrivilegeBanner = () => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Alert
        tone="info"
        title="Your organization is using legacy privilege management"
        actions={
          <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
            Learn more & upgrade
          </Button>
        }
      >
        We&apos;ve developed an improved privilege management system to better serve your security
        needs. Upgrade to our new permission-based approach that allows you to explicitly designate
        who can modify specific access levels, rather than relying on hierarchy comparisons.
      </Alert>
      {open && <UpgradePrivilegeSystemDialog onOpenChange={setOpen} />}
    </>
  );
};
