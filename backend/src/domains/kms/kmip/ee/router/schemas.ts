import { z } from "zod";

import { KmipKeyAlgorithm } from "../models/kmip-key-algorithm";
import { KmipServerAltNames } from "../models/kmip-server-alt-names";
import { KmipServerCertificateTtl } from "../models/kmip-server-certificate-ttl";

export const kmipKeyAlgorithmField = z.enum(KmipKeyAlgorithm.ALLOWED, {
  errorMap: (issue, ctx) => ({
    message:
      issue.code === z.ZodIssueCode.invalid_enum_value && KmipKeyAlgorithm.isComposite(String(issue.received))
        ? KmipKeyAlgorithm.COMPOSITE_MESSAGE
        : ctx.defaultError
  })
});

export const kmipServerHostnamesOrIpsField = z
  .string()
  .trim()
  .default("")
  .transform((list) => KmipServerAltNames.fromList(list).toString())
  .refine((list) => KmipServerAltNames.fromList(list).isValid(), KmipServerAltNames.INVALID_NAME_MESSAGE)
  .refine((list) => KmipServerAltNames.fromList(list).fitsColumn(), KmipServerAltNames.TOO_LONG_MESSAGE);

export const kmipCertificateTtlField = z
  .string()
  .refine(
    (ttl) => KmipServerCertificateTtl.isAtLeastFloor(ttl),
    "TTL must be a valid duration of at least 1 hour (e.g. 12h, 30d, 1y)"
  );
