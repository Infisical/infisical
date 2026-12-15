import { Alert } from "@infisical/cipher/ui/alert";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Grid, Stack } from "@infisical/cipher/ui/layout";
import { Switch } from "@infisical/cipher/ui/switch";
import { SmallText } from "@infisical/cipher/ui/text";

import {
  iisBindingKey,
  isSavedRowRemoved,
  REMOVED_IIS_BINDING_NOTICE
} from "@app/components/pki-syncs/forms/pki-sync-saved-rows";
import { PkiSyncFormSchema } from "@app/components/pki-syncs/forms/schemas/pki-sync-schema";
import {
  EMPTY_IIS_BINDING_ROW,
  MAX_IIS_BINDINGS
} from "@app/components/pki-syncs/forms/schemas/windows-certificate-store-pki-sync-destination-schema";
import type { TWindowsIisBinding } from "@app/hooks/api/pkiSyncs/types";

import { schemaErrors, valueAt } from "../draft-values";
import { TextField, usePkiSyncDraft } from "../fields";
import { useDraftList } from "./destination-options";

const BASE = "syncOptions.iisBindings";

export function PkiSyncIisBindingsFields() {
  const { values, saved, errors, setValue } = usePkiSyncDraft();
  const bindings = useDraftList<Partial<TWindowsIisBinding>>(BASE);
  const isSavedBindingRemoved = isSavedRowRemoved(
    valueAt(saved, BASE) as Partial<TWindowsIisBinding>[] | undefined,
    bindings.items,
    iisBindingKey
  );
  const atLimit = bindings.items.length >= MAX_IIS_BINDINGS;
  // Errors show on Continue or Save, but SNI makes Hostname required, so that rule is checked as soon as either
  // field changes.
  const liveErrors = bindings.items.some((binding) => binding.sni)
    ? schemaErrors(PkiSyncFormSchema, values, [BASE])
    : {};

  return (
    <Stack gap={12}>
      {bindings.items.map((binding, index) => {
        const path = `${BASE}.${index}`;
        const hostname = `${path}.hostname`;
        const isSniOn = Boolean(binding.sni);
        const hostnameError = errors[hostname] ?? (isSniOn ? liveErrors[hostname] : undefined);
        return (
          <Card
            key={bindings.keys[index]}
            variant="framed"
            size="sm"
            title={`Binding ${index + 1}`}
            action={
              <Button
                type="button"
                variant="ghost"
                size="icon"
                icon="trash"
                iconOnly
                aria-label={`Remove binding ${index + 1}`}
                onClick={() => bindings.remove(index)}
              />
            }
          >
            <Stack gap={16}>
              <Grid columns={2} gap={16}>
                <TextField name={`${path}.siteName`} label="Site" placeholder="Default Web Site" />
                <Field
                  label="Hostname"
                  optional={!isSniOn}
                  description="Leave empty to answer requests for any hostname on this IP address and port. SNI needs a hostname."
                  error={hostnameError}
                >
                  <Input
                    name={hostname}
                    value={(valueAt(values, hostname) as string | undefined) ?? ""}
                    onChange={(event) => setValue(hostname, event.target.value)}
                    placeholder="www.example.com"
                    invalid={Boolean(hostnameError)}
                    mono
                    autoComplete="off"
                  />
                </Field>
                <TextField name={`${path}.ipAddress`} label="IP address" placeholder="*" mono />
                <TextField name={`${path}.port`} label="Port" placeholder="443" numeric />
              </Grid>
              <Switch
                label="SNI"
                checked={isSniOn}
                onCheckedChange={(checked) => setValue(`${path}.sni`, checked)}
              />
            </Stack>
          </Card>
        );
      })}
      <div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          icon="plus"
          disabledReason={atLimit ? `A sync holds up to ${MAX_IIS_BINDINGS} bindings` : undefined}
          onClick={() => bindings.append({ ...EMPTY_IIS_BINDING_ROW })}
        >
          Add binding
        </Button>
      </div>
      <SmallText muted>Up to {MAX_IIS_BINDINGS} bindings.</SmallText>
      {isSavedBindingRemoved && <Alert tone="info">{REMOVED_IIS_BINDING_NOTICE}</Alert>}
    </Stack>
  );
}
