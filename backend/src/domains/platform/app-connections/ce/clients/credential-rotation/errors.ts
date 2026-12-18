import { AxiosError } from "axios";

import { ExternalSystemError } from "@app/domains/lib/errors";

import { TCredentialRotationProviderFactory } from "../../services/dependencies";

// The rotation records the message as its last result, so an HTTP failure a provider left unmapped reports the
// response body the provider sent.
const toRotationError = (error: unknown) => {
  if (!(error instanceof AxiosError)) return error;
  return new ExternalSystemError({
    message: error.response?.data ? JSON.stringify(error.response.data) : error.message,
    cause: error
  });
};

export const mappingHttpErrors =
  (factory: TCredentialRotationProviderFactory): TCredentialRotationProviderFactory =>
  (connection, services) => {
    const provider = factory(connection, services);
    return {
      ...provider,
      createCredential: async (...args) => {
        try {
          return await provider.createCredential(...args);
        } catch (error) {
          throw toRotationError(error);
        }
      }
    };
  };
