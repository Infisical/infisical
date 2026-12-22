// A plain Error so a caller decrypting stored data answers 500, like KmsCiphertextUndecryptableError.
export class RootKeyCiphertextUndecryptableError extends Error {
  constructor(
    // Versions a reading named that this pod holds no key for. A pod that has not loaded a newer root key yet can
    // reload and retry instead of failing.
    readonly missingVersions: number[],
    cause?: unknown
  ) {
    super(
      missingVersions.length
        ? `The value was encrypted with root key version ${missingVersions.join(", ")}, which this instance has not loaded`
        : "No loaded root key could decrypt the value",
      { cause }
    );
    this.name = "RootKeyCiphertextUndecryptableError";
  }
}
