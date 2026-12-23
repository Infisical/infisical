import { randomBytes } from "node:crypto";

import { symmetricCipherService, SymmetricKeyAlgorithm } from "@app/lib/crypto/cipher";

import { TExternalKmsProviders } from "../services/dependencies";

// Stands in for AWS, GCP and Azure: real AES-GCM under one key per fake, and a hook that runs on every provider call so a
// test can check what else is happening at that moment (an open transaction, say).
export class FakeExternalKmsProviders {
  readonly key = randomBytes(32);

  calls = 0;

  failValidation = false;

  onCall?: () => Promise<void>;

  // The inputs each AWS client was built with, which is what AssumeRole would be sent.
  readonly awsInputs: unknown[] = [];

  // What each Azure client was built with, and the wrapped project keys an update was proven on.
  readonly azureClients: { inputs: unknown; kmsId?: string }[] = [];

  readonly azureUnwrapChecks: Buffer[] = [];

  readonly providers: TExternalKmsProviders;

  constructor() {
    const cipher = symmetricCipherService(SymmetricKeyAlgorithm.AES_GCM_256);
    const client = (inputs: unknown) => ({
      validateConnection: async () => {
        await this.call();
        if (this.failValidation) throw new Error("connection refused");
        return true;
      },
      encrypt: async (data: Buffer) => {
        await this.call();
        return { encryptedBlob: cipher.encrypt(data, this.key) };
      },
      decrypt: async (blob: Buffer) => {
        await this.call();
        return { data: cipher.decrypt(blob, this.key) };
      },
      cleanup: async () => undefined,
      generateInputKmsKey: async () => inputs,
      getKeysList: async () => ({ keys: ["fake-key"] }),
      validateUnwrap: async (blobs: Buffer[]) => {
        await this.call();
        this.azureUnwrapChecks.push(...blobs);
        if (this.failValidation) throw new Error("connection refused");
        blobs.forEach((blob) => cipher.decrypt(blob, this.key));
      }
    });
    this.providers = {
      aws: (async ({ inputs }: { inputs: unknown }) => {
        this.awsInputs.push(inputs);
        return client(inputs);
      }) as unknown as TExternalKmsProviders["aws"],
      gcp: (async ({ inputs }: { inputs: unknown }) => client(inputs)) as unknown as TExternalKmsProviders["gcp"],
      azure: (async (args: { inputs: unknown; kmsId?: string }) => {
        this.azureClients.push(args);
        return client(args.inputs);
      }) as unknown as TExternalKmsProviders["azure"]
    };
  }

  private async call() {
    this.calls += 1;
    if (this.onCall) await this.onCall();
  }
}
