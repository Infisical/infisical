import { type ReactNode, useState } from "react";
import { Alert, AlertDescription } from "@infisical/cipher/ui/alert";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { Select } from "@infisical/cipher/ui/select";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle
} from "@infisical/cipher/ui/sheet";
import { Switch } from "@infisical/cipher/ui/switch";
import { Textarea } from "@infisical/cipher/ui/textarea";

import { KmsPqcUpgradeIntent } from "@app/components/license/UpgradeGate/capability-upgrade-intents";
import { isPqcKmsAlgorithm, keyUsageDefaultOption, kmsKeyUsageOptions } from "@app/helpers/kms";
import {
  AsymmetricKeyAlgorithm,
  HmacAlgorithm,
  KemAlgorithm,
  KmsKeyUsage,
  SymmetricKeyAlgorithm,
  type TCmek
} from "@app/hooks/api/cmeks/types";
import { slugSchema } from "@app/lib/schemas/slugSchema";

import { failed, saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { useUpgradeGate } from "../../license";
import { algorithmLabel, usageLabel } from "./shared";

type Algorithm = TCmek["algorithm"];

const algorithmsByUsage: Record<KmsKeyUsage, Algorithm[]> = {
  [KmsKeyUsage.ENCRYPT_DECRYPT]: Object.values(SymmetricKeyAlgorithm),
  [KmsKeyUsage.SIGN_VERIFY]: Object.values(AsymmetricKeyAlgorithm),
  [KmsKeyUsage.GENERATE_VERIFY_MAC]: Object.values(HmacAlgorithm),
  [KmsKeyUsage.ENCAPSULATE_DECAPSULATE]: Object.values(KemAlgorithm)
};
const legacyHmac: string[] = [HmacAlgorithm.HMAC_SHA_1, HmacAlgorithm.HMAC_SHA_224];
const usageOptions = Object.values(KmsKeyUsage).map((value) => ({
  value,
  label: usageLabel[value]
}));
const nameSchema = slugSchema({ min: 1, max: 32, field: "Name" });

export const KeySheet = ({
  orgId,
  projectId,
  cmek,
  onClose
}: {
  orgId: string;
  projectId: string;
  cmek?: TCmek;
  onClose: () => void;
}) => {
  const kms = useV4Adapter("kms");
  const create = kms.useCreateKey();
  const update = kms.useUpdateKey();
  const {
    data: subscription,
    isPending: isSubscriptionPending,
    isError: isSubscriptionError,
    refetch: refetchSubscription
  } = useV4Adapter("billing").useSubscription(orgId);
  const { openUpgradeGate, upgradeGate } = useUpgradeGate();
  const [name, setName] = useState(cmek?.name ?? "");
  const [description, setDescription] = useState(cmek?.description ?? "");
  const [keyUsage, setKeyUsage] = useState(cmek?.keyUsage ?? KmsKeyUsage.ENCRYPT_DECRYPT);
  const [algorithm, setAlgorithm] = useState<Algorithm>(
    cmek?.algorithm ?? SymmetricKeyAlgorithm.AES_GCM_256
  );
  const [isExportable, setIsExportable] = useState(cmek?.isExportable ?? true);
  const [hasDeleteProtection, setHasDeleteProtection] = useState(
    cmek?.hasDeleteProtection ?? false
  );
  const [errors, setErrors] = useState<{ name?: string; description?: string }>({});
  const [pending, setPending] = useState(false);

  const isPqcSelected = !cmek && isPqcKmsAlgorithm(algorithm);
  const isSelectedAlgorithmLocked = isPqcSelected && Boolean(subscription) && !subscription?.kmsPqc;
  const isPqcSubscriptionLoading = isPqcSelected && isSubscriptionPending;
  const isPqcSubscriptionError = isPqcSelected && !isSubscriptionPending && isSubscriptionError;
  let submitDisabledReason: string | undefined;
  if (isPqcSubscriptionLoading) {
    submitDisabledReason = "Checking organization plan...";
  } else if (isPqcSubscriptionError) {
    submitDisabledReason = "Retry the plan check before creating a post-quantum key";
  }

  const submit = async () => {
    if (isPqcSubscriptionLoading || isPqcSubscriptionError) return;
    if (isSelectedAlgorithmLocked) {
      openUpgradeGate({
        paywallKey: "kms.pqc-key",
        intent: KmsPqcUpgradeIntent
      });
      return;
    }
    const parsedName = nameSchema.safeParse(name);
    const next = {
      name: parsedName.success ? undefined : parsedName.error.issues[0]?.message,
      description:
        description.trim().length > 255 ? "Description must be at most 255 characters" : undefined
    };
    setErrors(next);
    if (next.name || next.description) return;
    setPending(true);
    try {
      if (cmek) {
        await update.mutateAsync({
          keyId: cmek.id,
          projectId,
          name,
          description,
          hasDeleteProtection
        });
        saved("Key updated");
      } else {
        await create.mutateAsync({
          projectId,
          name,
          description,
          keyUsage,
          algorithm,
          isExportable,
          hasDeleteProtection
        });
        saved("Key created");
      }
      onClose();
    } catch (error) {
      failed(cmek ? "Failed to update key" : "Failed to create key", error);
    } finally {
      setPending(false);
    }
  };

  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent size="md" pending={pending}>
        <form
          autoComplete="off"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <SheetHeader>
            <SheetTitle>{cmek ? `Edit ${cmek.name}` : "Create key"}</SheetTitle>
          </SheetHeader>
          <SheetBody>
            <Stack gap={16}>
              <Field
                label="Name"
                description="Lowercase letters, numbers and hyphens."
                error={errors.name}
                wide
              >
                <Input
                  autoFocus
                  placeholder="my-secret-key"
                  value={name}
                  invalid={Boolean(errors.name)}
                  onChange={(event) => setName(event.target.value)}
                />
              </Field>
              {!cmek && (
                <>
                  <Field label="Key usage" description={kmsKeyUsageOptions[keyUsage].tooltip} wide>
                    <Select
                      label="Key usage"
                      value={keyUsage}
                      options={usageOptions}
                      onChange={(value) => {
                        const usage = value as KmsKeyUsage;
                        setKeyUsage(usage);
                        setAlgorithm(keyUsageDefaultOption[usage]);
                      }}
                    />
                  </Field>
                  <Field label="Algorithm" wide>
                    <Select
                      label="Algorithm"
                      value={algorithm}
                      onValueChange={(value) => setAlgorithm(value as Algorithm)}
                      options={algorithmsByUsage[keyUsage].map((value) => {
                        const locked =
                          isPqcKmsAlgorithm(value) &&
                          Boolean(subscription) &&
                          !subscription?.kmsPqc;
                        let badge: ReactNode;
                        if (locked) badge = <Badge tone="soft">Enterprise</Badge>;
                        else if (legacyHmac.includes(value))
                          badge = <Badge tone="warn">Legacy</Badge>;
                        return {
                          value,
                          label: algorithmLabel(value),
                          badge
                        };
                      })}
                    />
                  </Field>
                  {isSelectedAlgorithmLocked && (
                    <Alert tone="info">
                      <AlertDescription>
                        Post-quantum algorithms require an Enterprise plan.
                      </AlertDescription>
                    </Alert>
                  )}
                  {isPqcSubscriptionError && (
                    <Alert tone="bad">
                      <AlertDescription>
                        Couldn&apos;t verify your organization&apos;s plan for post-quantum keys.{" "}
                        <Button
                          variant="link"
                          type="button"
                          onClick={() => {
                            refetchSubscription();
                          }}
                        >
                          Retry
                        </Button>
                      </AlertDescription>
                    </Alert>
                  )}
                </>
              )}
              <Field label="Description" optional error={errors.description} wide>
                <Textarea
                  value={description}
                  aria-invalid={Boolean(errors.description) || undefined}
                  onChange={(event) => setDescription(event.target.value)}
                />
              </Field>
              <div>
                {!cmek && (
                  <Switch
                    layout="row"
                    label="Allow export"
                    description="People with the export permission can export this key's material. This can't be changed after the key is created."
                    checked={isExportable}
                    onChange={setIsExportable}
                  />
                )}
                <Switch
                  layout="row"
                  label="Delete protection"
                  description="Blocks deleting this key while it's on."
                  checked={hasDeleteProtection}
                  onChange={setHasDeleteProtection}
                />
              </div>
            </Stack>
          </SheetBody>
          <SheetFooter>
            <Inline gap={8} justify="end">
              <Button
                variant="ghost"
                type="button"
                disabledReason={
                  pending ? `Wait for the key to be ${cmek ? "saved" : "created"}` : undefined
                }
                onClick={onClose}
              >
                Cancel
              </Button>
              <Button
                variant="accent"
                type="submit"
                loading={pending}
                disabledReason={submitDisabledReason}
              >
                {cmek ? "Save changes" : "Create key"}
              </Button>
            </Inline>
          </SheetFooter>
        </form>
      </SheetContent>
      {upgradeGate}
    </Sheet>
  );
};
