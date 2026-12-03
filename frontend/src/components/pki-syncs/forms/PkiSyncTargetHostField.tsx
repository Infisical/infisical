import { useState } from "react";
import { Controller, useFormContext } from "react-hook-form";
import { Info } from "lucide-react";

import {
  Combobox,
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  FieldTitle,
  Input,
  TextArea,
  Toggle,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import { isWinRMPkiSync } from "@app/helpers/pkiSyncs";
import { useDebounce } from "@app/hooks";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { useLdapConnectionListMachines } from "@app/hooks/api/appConnections/ldap";
import { PkiSync } from "@app/hooks/api/pkiSyncs";
import { useCanSetTargetHost } from "@app/hooks/api/pkiSyncs/usePkiSyncPermissions";

import { TPkiSyncForm } from "./schemas/pki-sync-schema";

type Props = {
  applicationId?: string | null;
};

export const PkiSyncTargetHostField = ({ applicationId }: Props) => {
  const { control, watch } = useFormContext<
    TPkiSyncForm & {
      destination: PkiSync.LinuxServer | PkiSync.WindowsServer | PkiSync.WindowsCertificateStore;
    }
  >();

  const connection = watch("connection");
  const destination = watch("destination");
  const canSetTargetHost = useCanSetTargetHost(applicationId);
  const [search, setSearch] = useState("");
  const [debouncedSearch] = useDebounce(search, 300);

  const isLdapConnection = connection?.app === AppConnection.LDAP;
  const { sslEnabled } = (watch("destinationConfig") ?? {}) as { sslEnabled?: boolean };

  const {
    data: machines,
    isPending,
    isError
  } = useLdapConnectionListMachines(connection?.id ?? "", debouncedSearch || undefined, {
    enabled: isLdapConnection && Boolean(connection?.id)
  });

  if (!isLdapConnection) return null;

  const windowsPortHint = sslEnabled ? "5986" : "5985";
  const defaultPortHint = isWinRMPkiSync(destination) ? windowsPortHint : "22";

  const options = (machines ?? []).map((machine) => ({
    value: machine.hostname,
    label: machine.hostname
  }));

  const hostField = (
    <Controller
      name="destinationConfig.host"
      control={control}
      render={({ field: { value, onChange }, fieldState: { error } }) => (
        <Field className="mb-4">
          <FieldLabel htmlFor="pki-sync-target-host">
            Target Host
            <Tooltip>
              <TooltipTrigger asChild>
                <Info />
              </TooltipTrigger>
              <TooltipContent className="max-w-sm">
                The machine this sync delivers to. The LDAP connection supplies the credential, so
                one connection can serve many hosts.
              </TooltipContent>
            </Tooltip>
          </FieldLabel>
          {isError ? (
            <Input
              id="pki-sync-target-host"
              value={value ?? ""}
              onChange={(event) => onChange(event.target.value)}
              placeholder="server01.corp.example.com"
              disabled={!canSetTargetHost}
              isError={Boolean(error)}
            />
          ) : (
            <Combobox
              id="pki-sync-target-host"
              value={value ? { value, label: value } : null}
              onValueChange={(newValue) => onChange(newValue?.value ?? "")}
              creation={{ onCreate: (inputValue) => onChange(inputValue.trim()) }}
              onInputValueChange={setSearch}
              options={options}
              isLoading={isPending}
              getOptionLabel={(option) => option.label}
              getOptionValue={(option) => option.value}
              placeholder="Select or enter a host..."
              isDisabled={!canSetTargetHost}
              isError={Boolean(error)}
            />
          )}
          <FieldError errors={[error]} />
          {!error && (
            <FieldDescription>
              {isError
                ? "The directory could not be listed, so enter the host name."
                : "Choose a machine from the directory, or enter a host this sync should reach."}
            </FieldDescription>
          )}
        </Field>
      )}
    />
  );

  return (
    <>
      {hostField}
      <Controller
        name="destinationConfig.port"
        control={control}
        render={({ field: { value, onChange }, fieldState: { error } }) => (
          <Field className="mb-4">
            <FieldLabel>Port</FieldLabel>
            <Input
              type="number"
              value={value ?? ""}
              onChange={(event) =>
                onChange(event.target.value === "" ? undefined : event.target.value)
              }
              placeholder={defaultPortHint}
              disabled={!canSetTargetHost}
              isError={Boolean(error)}
            />
            <FieldError errors={[error]} />
            {!error && (
              <FieldDescription>
                Leave empty to use {defaultPortHint}. Set a value only if the listener is on a
                non-standard port.
              </FieldDescription>
            )}
          </Field>
        )}
      />
      {isWinRMPkiSync(destination) && (
        <>
          <Controller
            name="destinationConfig.sslEnabled"
            control={control}
            render={({ field: { value, onChange } }) => (
              <Field orientation="horizontal" className="mb-4">
                <FieldContent>
                  <FieldTitle>Enable SSL</FieldTitle>
                  <FieldDescription>
                    Connect over HTTPS. When disabled, HTTP with NTLM message encryption is used and
                    no server certificate is required.
                  </FieldDescription>
                </FieldContent>
                <Toggle
                  id="target-ssl-enabled"
                  checked={Boolean(value)}
                  onCheckedChange={onChange}
                  disabled={!canSetTargetHost}
                />
              </Field>
            )}
          />
          {sslEnabled && (
            <Controller
              name="destinationConfig.sslCertificate"
              control={control}
              render={({ field: { value, onChange }, fieldState: { error } }) => (
                <Field className="mb-4">
                  <FieldLabel>SSL Certificate</FieldLabel>
                  <TextArea
                    value={(value as string) ?? ""}
                    onChange={(event) => onChange(event.target.value || undefined)}
                    placeholder={"-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----"}
                    disabled={!canSetTargetHost}
                    isError={Boolean(error)}
                    className="min-h-32"
                  />
                  <FieldError errors={[error]} />
                  {!error && (
                    <FieldDescription>
                      Leave empty to verify against the system trust store, or paste the
                      listener&apos;s certificate to verify a self-signed WinRM HTTPS listener.
                    </FieldDescription>
                  )}
                </Field>
              )}
            />
          )}
          {sslEnabled && (
            <Controller
              name="destinationConfig.sslRejectUnauthorized"
              control={control}
              render={({ field: { value, onChange } }) => (
                <Field orientation="horizontal" className="mb-4">
                  <FieldContent>
                    <FieldTitle>Reject Unauthorized</FieldTitle>
                    <FieldDescription>
                      If enabled, Infisical only connects when the listener presents a valid,
                      trusted certificate.
                    </FieldDescription>
                  </FieldContent>
                  <Toggle
                    disabled={!canSetTargetHost}
                    id="target-ssl-reject-unauthorized"
                    checked={value !== false}
                    onCheckedChange={onChange}
                  />
                </Field>
              )}
            />
          )}
        </>
      )}
      {destination === PkiSync.LinuxServer && (
        <Controller
          name="destinationConfig.sshHostKeys"
          control={control}
          render={({ field: { value, onChange }, fieldState: { error } }) => (
            <Field className="mb-4">
              <FieldLabel>
                Trusted Host Keys <span className="text-muted">(optional)</span>
              </FieldLabel>
              <TextArea
                value={(value as string) ?? ""}
                onChange={(event) => onChange(event.target.value || undefined)}
                placeholder={"ssh-rsa AAAAB3NzaC1yc2E...\necdsa-sha2-nistp256 AAAAE2VjZHNh..."}
                disabled={!canSetTargetHost}
                isError={Boolean(error)}
                className="min-h-24 font-mono text-xs"
              />
              <FieldError errors={[error]} />
              {!error && (
                <FieldDescription>
                  If set, the sync only connects when the host presents one of these keys. Paste the
                  output of <code>ssh-keyscan &lt;host&gt;</code>.
                </FieldDescription>
              )}
            </Field>
          )}
        />
      )}
    </>
  );
};
