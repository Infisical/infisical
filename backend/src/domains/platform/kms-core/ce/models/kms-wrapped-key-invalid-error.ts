export class KmsWrappedKeyInvalidError extends Error {
  constructor(cause: unknown) {
    super("The KMS key could not unwrap the wrapped key", { cause });
    this.name = "KmsWrappedKeyInvalidError";
  }
}
