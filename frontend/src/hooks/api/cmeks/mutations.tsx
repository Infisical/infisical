import { useMutation, useQueryClient } from "@tanstack/react-query";

import { encodeBase64 } from "@app/components/utilities/cryptography/crypto";
import { apiRequest } from "@app/config/request";
import { cmekKeys } from "@app/hooks/api/cmeks/queries";
import {
  TCmekBulkExportPrivateKeysDTO,
  TCmekBulkExportPrivateKeysResponse,
  TCmekBulkImportKeysDTO,
  TCmekBulkImportKeysResponse,
  TCmekDecapsulate,
  TCmekDecapsulateResponse,
  TCmekDecrypt,
  TCmekDecryptResponse,
  TCmekEncapsulate,
  TCmekEncapsulateResponse,
  TCmekEncrypt,
  TCmekEncryptResponse,
  TCmekGenerateMac,
  TCmekGenerateMacResponse,
  TCmekSign,
  TCmekSignResponse,
  TCmekUnwrapKey,
  TCmekUnwrapKeyResponse,
  TCmekVerify,
  TCmekVerifyMac,
  TCmekVerifyMacResponse,
  TCmekVerifyResponse,
  TCmekWrapKey,
  TCmekWrapKeyResponse,
  TCreateCmek,
  TDeleteCmek,
  TRotateCmek,
  TUpdateCmek
} from "@app/hooks/api/cmeks/types";

export const useCreateCmek = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (payload: TCreateCmek) => {
      const { data } = await apiRequest.post("/api/v1/kms/keys", payload);

      return data;
    },
    onSuccess: (_, { projectId }) => {
      queryClient.invalidateQueries({ queryKey: cmekKeys.getCmeksByProjectId({ projectId }) });
    }
  });
};

export const useUpdateCmek = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      keyId,
      name,
      description,
      isDisabled,
      hasDeleteProtection,
      isPublicKeyPublished
    }: TUpdateCmek) => {
      const { data } = await apiRequest.patch(`/api/v1/kms/keys/${keyId}`, {
        name,
        description,
        isDisabled,
        hasDeleteProtection,
        isPublicKeyPublished
      });

      return data;
    },
    onSuccess: (_, { projectId }) => {
      queryClient.invalidateQueries({ queryKey: cmekKeys.getCmeksByProjectId({ projectId }) });
    }
  });
};

export const useRotateCmek = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ keyId }: TRotateCmek) => {
      const { data } = await apiRequest.post(`/api/v1/kms/keys/${keyId}/rotate`);

      return data;
    },
    onSuccess: (_, { projectId }) => {
      queryClient.invalidateQueries({ queryKey: cmekKeys.getCmeksByProjectId({ projectId }) });
    }
  });
};

export const useDeleteCmek = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ keyId }: TDeleteCmek) => {
      const { data } = await apiRequest.delete(`/api/v1/kms/keys/${keyId}`);

      return data;
    },
    onSuccess: (_, { projectId }) => {
      queryClient.invalidateQueries({ queryKey: cmekKeys.getCmeksByProjectId({ projectId }) });
    }
  });
};

export const useCmekEncrypt = () => {
  return useMutation({
    mutationFn: async ({ keyId, plaintext, isBase64Encoded }: TCmekEncrypt) => {
      const { data } = await apiRequest.post<TCmekEncryptResponse>(
        `/api/v1/kms/keys/${keyId}/encrypt`,
        {
          plaintext: isBase64Encoded ? plaintext : encodeBase64(Buffer.from(plaintext))
        }
      );

      return data;
    }
  });
};

export const useCmekSign = () => {
  return useMutation({
    mutationFn: async ({
      keyId,
      data,
      signingAlgorithm,
      isBase64Encoded
    }: TCmekSign & { isBase64Encoded: boolean }) => {
      const res = await apiRequest.post<TCmekSignResponse>(`/api/v1/kms/keys/${keyId}/sign`, {
        data: isBase64Encoded ? data : encodeBase64(Buffer.from(data)),
        signingAlgorithm
      });

      return res.data;
    }
  });
};

export const useCmekVerify = () => {
  return useMutation({
    mutationFn: async ({
      keyId,
      data,
      signature,
      signingAlgorithm,
      isBase64Encoded
    }: TCmekVerify & { isBase64Encoded: boolean }) => {
      const res = await apiRequest.post<TCmekVerifyResponse>(`/api/v1/kms/keys/${keyId}/verify`, {
        data: isBase64Encoded ? data : encodeBase64(Buffer.from(data)),
        signature,
        signingAlgorithm
      });

      return res.data;
    }
  });
};

export const useCmekGenerateMac = () => {
  return useMutation({
    mutationFn: async ({
      keyId,
      data,
      isBase64Encoded
    }: TCmekGenerateMac & { isBase64Encoded: boolean }) => {
      const res = await apiRequest.post<TCmekGenerateMacResponse>(
        `/api/v1/kms/keys/${keyId}/generate-mac`,
        {
          data: isBase64Encoded ? data : encodeBase64(Buffer.from(data))
        }
      );

      return res.data;
    }
  });
};

export const useCmekVerifyMac = () => {
  return useMutation({
    mutationFn: async ({
      keyId,
      data,
      mac,
      isBase64Encoded
    }: TCmekVerifyMac & { isBase64Encoded: boolean }) => {
      const res = await apiRequest.post<TCmekVerifyMacResponse>(
        `/api/v1/kms/keys/${keyId}/verify-mac`,
        {
          data: isBase64Encoded ? data : encodeBase64(Buffer.from(data)),
          mac
        }
      );

      return res.data;
    }
  });
};

export const useCmekEncapsulate = () => {
  return useMutation({
    mutationFn: async ({ keyId }: TCmekEncapsulate) => {
      const { data } = await apiRequest.post<TCmekEncapsulateResponse>(
        `/api/v1/kms/keys/${keyId}/encapsulate`
      );

      return data;
    }
  });
};

export const useCmekDecapsulate = () => {
  return useMutation({
    mutationFn: async ({ keyId, ciphertext }: TCmekDecapsulate) => {
      const { data } = await apiRequest.post<TCmekDecapsulateResponse>(
        `/api/v1/kms/keys/${keyId}/decapsulate`,
        { ciphertext }
      );

      return data;
    }
  });
};

export const useCmekWrapKey = () => {
  return useMutation({
    mutationFn: async ({ keyId, plaintext, isBase64Encoded }: TCmekWrapKey) => {
      const { data } = await apiRequest.post<TCmekWrapKeyResponse>(
        `/api/v1/kms/keys/${keyId}/wrap-key`,
        {
          plaintext: isBase64Encoded ? plaintext : encodeBase64(Buffer.from(plaintext))
        }
      );

      return data;
    }
  });
};

export const useCmekUnwrapKey = () => {
  return useMutation({
    mutationFn: async ({ keyId, wrappedKey }: TCmekUnwrapKey) => {
      const { data } = await apiRequest.post<TCmekUnwrapKeyResponse>(
        `/api/v1/kms/keys/${keyId}/unwrap-key`,
        { wrappedKey }
      );

      return data;
    }
  });
};

export const useCmekDecrypt = () => {
  return useMutation({
    mutationFn: async ({ keyId, ciphertext }: TCmekDecrypt) => {
      const { data } = await apiRequest.post<TCmekDecryptResponse>(
        `/api/v1/kms/keys/${keyId}/decrypt`,
        {
          ciphertext
        }
      );

      return data;
    }
  });
};

export const useBulkExportCmekPrivateKeys = () => {
  return useMutation({
    mutationFn: async ({ keyIds }: TCmekBulkExportPrivateKeysDTO) => {
      const { data } = await apiRequest.post<TCmekBulkExportPrivateKeysResponse>(
        "/api/v1/kms/keys/bulk-export-private-keys",
        { keyIds }
      );

      return data;
    }
  });
};

export const useBulkImportCmekKeys = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ projectId, keys }: TCmekBulkImportKeysDTO) => {
      const { data } = await apiRequest.post<TCmekBulkImportKeysResponse>(
        "/api/v1/kms/keys/bulk-import",
        { projectId, keys }
      );

      return data;
    },
    onSuccess: (_, { projectId }) => {
      queryClient.invalidateQueries({ queryKey: cmekKeys.getCmeksByProjectId({ projectId }) });
    }
  });
};
