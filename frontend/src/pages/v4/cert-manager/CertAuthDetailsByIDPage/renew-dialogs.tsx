import { useId, useState } from "react";
import { Button } from "@infisical/cipher/ui/button";
import { DatePicker } from "@infisical/cipher/ui/date-picker";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { Field } from "@infisical/cipher/ui/field";
import { Stack } from "@infisical/cipher/ui/layout";
import { Select } from "@infisical/cipher/ui/select";
import { addDays, differenceInCalendarDays, format, parseISO } from "date-fns";

import { CaRenewalType, CaSigningConfigType } from "@app/hooks/api/ca/enums";
import type { TCaSigningConfig } from "@app/hooks/api/ca/queries";

import { failed, saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";

const invalidDate = (value: string) => !value || Number.isNaN(new Date(value).getTime());

const suggestedNotAfter = ({
  notBefore,
  notAfter,
  parentNotAfter
}: {
  notBefore?: string;
  notAfter?: string;
  parentNotAfter?: string;
}) => {
  if (!notBefore || !notAfter) return "";
  const days = differenceInCalendarDays(parseISO(notAfter), parseISO(notBefore));
  if (days <= 0) return "";
  const suggested = format(addDays(new Date(), days), "yyyy-MM-dd");
  if (!parentNotAfter) return suggested;
  const parentEnd = format(parseISO(parentNotAfter), "yyyy-MM-dd");
  if (parentEnd <= format(new Date(), "yyyy-MM-dd")) return "";
  return parentEnd < suggested ? parentEnd : suggested;
};

export const RenewCaDialog = ({
  caId,
  validity,
  signingConfig,
  open,
  onClose
}: {
  caId: string;
  validity: { notBefore?: string; notAfter?: string; parentNotAfter?: string };
  signingConfig?: TCaSigningConfig | null;
  open: boolean;
  onClose: () => void;
}) => {
  const adapter = useV4Adapter("certificateAuthorities");
  const renew = adapter.useRenewCa();
  const venafi = adapter.useInstallCaCertificateVenafi();
  const adcs = adapter.useInstallCaCertificateAdcs();
  const formId = useId();
  const [picked, setPicked] = useState<string>();
  const notAfter = picked ?? suggestedNotAfter(validity);
  const [error, setError] = useState<string>();
  const provider =
    (signingConfig?.type === CaSigningConfigType.VENAFI && "Venafi") ||
    (signingConfig?.type === CaSigningConfigType.AZURE_ADCS && "ADCS") ||
    undefined;
  const pending = renew.isPending || venafi.isPending || adcs.isPending;

  const close = () => {
    setPicked(undefined);
    setError(undefined);
    onClose();
  };

  const submit = async () => {
    if (provider) {
      try {
        await (provider === "Venafi" ? venafi : adcs).mutateAsync({ caId });
        saved("Certificate renewal queued");
        close();
      } catch (failure) {
        failed(`Could not renew the CA certificate through ${provider}`, failure);
      }
      return;
    }
    if (invalidDate(notAfter)) {
      setError("Enter a valid date");
      return;
    }
    try {
      await renew.mutateAsync({ caId, notAfter, type: CaRenewalType.EXISTING });
      saved("CA renewed");
      close();
    } catch (failure) {
      failed("Could not renew the CA", failure);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !pending && close()}>
      <DialogContent pending={pending}>
        <DialogHeader>
          <DialogTitle>Renew CA</DialogTitle>
          <DialogDescription>
            {(provider === "Venafi" &&
              "This CA signs through Venafi TLS Protect Cloud. Renewing submits a new CSR to Venafi and installs the renewed certificate.") ||
              (provider === "ADCS" &&
                "This CA signs through Azure ADCS. Renewing submits a new CSR to ADCS and installs the renewed certificate.") ||
              "Issues a new CA certificate with the same key pair."}
          </DialogDescription>
        </DialogHeader>
        <form
          id={formId}
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          {!provider && (
            <Stack gap={16}>
              <Field label="Valid until" error={error}>
                <DatePicker
                  width="sm"
                  value={notAfter ? parseISO(notAfter) : undefined}
                  disabled={[
                    { before: addDays(new Date(), 1) },
                    ...(validity.parentNotAfter
                      ? [{ after: parseISO(validity.parentNotAfter) }]
                      : [])
                  ]}
                  onValueChange={(date) => {
                    setPicked(date ? format(date, "yyyy-MM-dd") : "");
                    setError(undefined);
                  }}
                />
              </Field>
            </Stack>
          )}
        </form>
        <DialogFooter>
          <Button variant="accent" type="submit" form={formId} loading={pending}>
            {provider ? `Renew via ${provider}` : "Renew"}
          </Button>
          <Button
            variant="outline"
            disabledReason={pending ? "Wait for the renewal to finish" : undefined}
            onClick={close}
          >
            Cancel
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

export const GenerateRootCertificateDialog = ({
  caId,
  open,
  onClose
}: {
  caId: string;
  open: boolean;
  onClose: () => void;
}) => {
  const generate = useV4Adapter("certificateAuthorities").useGenerateCaCertificate();
  const formId = useId();
  const [notAfter, setNotAfter] = useState("");
  const [maxPathLength, setMaxPathLength] = useState("-1");
  const [error, setError] = useState<string>();

  const close = () => {
    setNotAfter("");
    setMaxPathLength("-1");
    setError(undefined);
    onClose();
  };

  const submit = async () => {
    if (invalidDate(notAfter)) {
      setError("Enter a valid date");
      return;
    }
    if (new Date(notAfter) <= new Date()) {
      setError("Valid until must be in the future");
      return;
    }
    try {
      await generate.mutateAsync({
        caId,
        notBefore: new Date().toISOString(),
        notAfter,
        maxPathLength: Number(maxPathLength)
      });
      saved("Root CA certificate generated");
      close();
    } catch (failure) {
      failed("Could not generate the root CA certificate", failure);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !generate.isPending && close()}>
      <DialogContent pending={generate.isPending}>
        <DialogHeader>
          <DialogTitle>Generate root CA certificate</DialogTitle>
        </DialogHeader>
        <form
          id={formId}
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <Stack gap={16}>
            <Field label="Valid until" error={error}>
              <DatePicker
                width="sm"
                value={notAfter ? parseISO(notAfter) : undefined}
                disabled={{ before: addDays(new Date(), 1) }}
                onValueChange={(date) => {
                  setNotAfter(date ? format(date, "yyyy-MM-dd") : "");
                  setError(undefined);
                }}
              />
            </Field>
            <Field
              label="Path length"
              description="How many intermediate CAs may follow this CA in the chain. -1 means no limit."
            >
              <Select
                aria-label="Path length"
                width="xs"
                value={maxPathLength}
                options={[-1, 0, 1, 2, 3, 4].map((value) => ({
                  value: String(value),
                  label: String(value)
                }))}
                onValueChange={setMaxPathLength}
              />
            </Field>
          </Stack>
        </form>
        <DialogFooter>
          <Button variant="accent" type="submit" form={formId} loading={generate.isPending}>
            Generate certificate
          </Button>
          <Button
            variant="outline"
            disabledReason={
              generate.isPending ? "Wait for the certificate to be generated" : undefined
            }
            onClick={close}
          >
            Cancel
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
