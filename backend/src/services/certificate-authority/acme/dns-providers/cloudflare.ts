/* eslint-disable no-await-in-loop */

import { isAxiosError } from "axios";

import { CloudflareClient, TCloudflareConnectionConfig } from "@app/domains/platform/app-connections/ce/module";

export const cloudflareInsertTxtRecord = async (
  connection: TCloudflareConnectionConfig,
  hostedZoneId: string,
  domain: string,
  value: string
) => {
  try {
    await new CloudflareClient(connection).createDnsRecord(hostedZoneId, {
      type: "TXT",
      name: domain,
      content: value,
      ttl: 60,
      proxied: false
    });
  } catch (error) {
    if (isAxiosError(error)) {
      const firstErrorMessage = (
        error.response?.data as {
          errors?: { message: string }[];
        }
      )?.errors?.[0]?.message;
      if (firstErrorMessage) {
        throw new Error(firstErrorMessage);
      }
    }
    throw error;
  }
};

export const cloudflareDeleteTxtRecord = async (
  connection: TCloudflareConnectionConfig,
  hostedZoneId: string,
  domain: string,
  value: string
) => {
  const client = new CloudflareClient(connection);

  const maxRetries = 3;
  const initialDelay = 3000;
  let retryCount = 0;
  let lastError: Error | null = null;

  while (retryCount < maxRetries) {
    try {
      const dnsRecords = await client.listDnsRecordsFirstPage(hostedZoneId, {
        type: "TXT",
        name: domain,
        content: value
      });

      if (Array.isArray(dnsRecords) && dnsRecords.length > 0) {
        const recordToDelete = dnsRecords.find(
          (record) => record.type === "TXT" && record.name === domain && record.content === value
        );

        if (recordToDelete) {
          await client.deleteDnsRecordWithJsonHeaders(hostedZoneId, recordToDelete.id);
          // Successfully deleted the record
          return;
        }
      }

      // Record not found - might not have propagated yet, retry with backoff
      retryCount += 1;
      if (retryCount < maxRetries) {
        const delay = initialDelay * 2 ** (retryCount - 1);
        await new Promise((resolve) => {
          setTimeout(resolve, delay);
        });
      }
    } catch (error) {
      lastError = error as Error;
      retryCount += 1;

      if (retryCount < maxRetries) {
        const delay = initialDelay * 2 ** (retryCount - 1);
        await new Promise((resolve) => {
          setTimeout(resolve, delay);
        });
      }
    }
  }

  if (lastError) {
    if (isAxiosError(lastError)) {
      const firstErrorMessage = (
        lastError.response?.data as {
          errors?: { message: string }[];
        }
      )?.errors?.[0]?.message;
      if (firstErrorMessage) {
        throw new Error(firstErrorMessage);
      }
    }
    throw lastError;
  }
};
