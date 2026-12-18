import { z } from "zod";

import { AcmeDnsProvider, CaStatus, CaType, GoDaddyProductType } from "@app/hooks/api/ca";
import {
  GCP_CAS_CA_POOL_NAME_FORMAT,
  GCP_CAS_CA_POOL_NAME_REGEX
} from "@app/hooks/api/ca/constants";
import { DigiCertCaPurpose } from "@app/hooks/api/ca/types";
import { slugSchema } from "@app/lib/schemas";

import {
  DIGICERT_MAX_DNS_ZONES,
  REQUIRED_EAB_DIRECTORIES,
  ZEROSSL_MAX_DNS_ZONES
} from "./constants";

const dnsZoneItemSchema = z
  .object({
    provider: z.nativeEnum(AcmeDnsProvider),
    appConnection: z
      .object({ id: z.string(), name: z.string() })
      .refine(({ id }) => Boolean(id), { message: "DNS App Connection is required" }),
    hostedZoneId: z.string().trim().max(1024)
  })
  .superRefine(({ provider, hostedZoneId }, ctx) => {
    if (hostedZoneId) return;
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["hostedZoneId"],
      message:
        provider === AcmeDnsProvider.ROUTE53 ? "Hosted Zone ID is required" : "Zone is required"
    });
  });

const checkDuplicateDnsZones = (
  dnsZones: { provider: AcmeDnsProvider; hostedZoneId: string }[] | undefined,
  ctx: z.RefinementCtx
) => {
  dnsZones?.forEach((zone, index) => {
    const firstIndex = dnsZones.findIndex(
      (other) => other.provider === zone.provider && other.hostedZoneId === zone.hostedZoneId
    );
    if (zone.hostedZoneId && firstIndex !== index) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["dnsZones", index, "hostedZoneId"],
        message: "This zone is already linked. Link each zone once."
      });
    }
  });
};

const baseSchema = z.object({
  type: z.nativeEnum(CaType),
  name: slugSchema({
    field: "Name"
  }),
  status: z.nativeEnum(CaStatus),
  hasDeleteProtection: z.boolean().optional()
});

const acmeConfigurationSchema = z
  .object({
    dnsAppConnection: z.object({
      id: z.string().min(1, "DNS Connection is required"),
      name: z.string()
    }),
    dnsProviderConfig: z
      .object({
        provider: z.nativeEnum(AcmeDnsProvider),
        hostedZoneId: z.string().trim()
      })
      // RFC 2136 can detect the zone from the DNS server; every other provider needs it
      .superRefine(({ provider, hostedZoneId }, ctx) => {
        if (!hostedZoneId && provider !== AcmeDnsProvider.Rfc2136) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Hosted Zone ID is required",
            path: ["hostedZoneId"]
          });
        }
      }),
    directoryUrl: z.string().trim().min(1, "Directory URL is required").url("Must be a valid URL"),
    accountEmail: z
      .string()
      .trim()
      .min(1, "Account Email is required")
      .email("Must be a valid email address"),
    eabKid: z.string().optional(),
    eabHmacKey: z.string().optional(),
    dnsResolver: z
      .string()
      .ip({ message: "Must be a valid IP address" })
      .or(z.literal(""))
      .optional()
  })
  .superRefine((data, ctx) => {
    if (REQUIRED_EAB_DIRECTORIES.includes(data.directoryUrl)) {
      if (!data.eabKid || data.eabKid.trim() === "") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "EAB Key Identifier (KID) is required for this directory URL",
          path: ["eabKid"]
        });
      }
    }
  });

const azureAdCsConfigurationSchema = z.object({
  azureAdcsConnection: z.object({
    id: z.string().min(1, "Azure ADCS Connection is required"),
    name: z.string()
  })
});

const adcsConfigurationSchema = z.object({
  adcsConnection: z.object({
    id: z.string().min(1, "ADCS Connection is required"),
    name: z.string()
  }),
  caName: z.string().trim().optional()
});

const awsPcaConfigurationSchema = z.object({
  awsConnection: z.object({
    id: z.string().min(1, "AWS Connection is required"),
    name: z.string()
  }),
  certificateAuthorityArn: z.string().trim().min(1, "Certificate Authority ARN is required"),
  region: z.string().min(1, "Region is required")
});

const gcpCasConfigurationSchema = z.object({
  gcpConnection: z.object({
    id: z.string().min(1, "GCP Connection is required"),
    name: z.string()
  }),
  caPoolName: z
    .string()
    .trim()
    .min(1, "CA Pool Name is required")
    .regex(
      GCP_CAS_CA_POOL_NAME_REGEX,
      `Enter the full resource name: ${GCP_CAS_CA_POOL_NAME_FORMAT}`
    )
});

const digicertConfigurationSchema = z
  .object({
    digicertConnection: z.object({
      id: z.string().min(1, "DigiCert Connection is required"),
      name: z.string()
    }),
    organizationId: z.coerce.number().int().positive("Organization is required"),
    productNameId: z.string().trim().min(1, "Product is required"),
    purpose: z.nativeEnum(DigiCertCaPurpose).optional(),
    csRequiresContact: z.boolean().optional(),
    verifiedContact: z
      .object({
        firstName: z.string().trim().max(128).optional(),
        lastName: z.string().trim().max(128).optional(),
        email: z.string().trim().max(255).optional(),
        jobTitle: z.string().trim().max(64).optional(),
        telephone: z.string().trim().max(32).optional()
      })
      .optional(),
    dnsZones: z.array(dnsZoneItemSchema).max(DIGICERT_MAX_DNS_ZONES).optional()
  })
  .superRefine((cfg, ctx) => {
    if (cfg.purpose !== DigiCertCaPurpose.CodeSigning || !cfg.csRequiresContact) return;
    const c = cfg.verifiedContact;
    const requiredFields: { key: keyof NonNullable<typeof c>; label: string }[] = [
      { key: "firstName", label: "First Name" },
      { key: "lastName", label: "Last Name" },
      { key: "email", label: "Email" },
      { key: "jobTitle", label: "Job Title" },
      { key: "telephone", label: "Telephone" }
    ];
    requiredFields.forEach(({ key, label }) => {
      if (!c?.[key] || c[key]?.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["verifiedContact", key],
          message: `${label} is required for code signing CAs`
        });
      }
    });
    if (c?.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c.email)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["verifiedContact", "email"],
        message: "Email must be valid"
      });
    }
  })
  .superRefine((cfg, ctx) => {
    if (cfg.purpose === DigiCertCaPurpose.CodeSigning) return;
    checkDuplicateDnsZones(cfg.dnsZones, ctx);
  });

const awsAcmPublicCaConfigurationSchema = z.object({
  awsConnection: z.object({
    id: z.string().min(1, "AWS Connection is required"),
    name: z.string()
  }),
  dnsConnection: z.object({
    id: z.string().min(1, "Route 53 Connection is required"),
    name: z.string()
  }),
  hostedZoneId: z.string().trim().min(1, "Hosted Zone ID is required"),
  region: z.string().min(1, "Region is required")
});

const venafiTppConfigurationSchema = z.object({
  venafiTppConnection: z.object({
    id: z.string().min(1, "Venafi TPP Connection is required"),
    name: z.string()
  }),
  policyDN: z.string().trim().min(1, "Policy DN is required")
});

const godaddyConfigurationSchema = z.object({
  godaddyConnection: z.object({
    id: z.string().min(1, "GoDaddy Connection is required"),
    name: z.string()
  }),
  productType: z.nativeEnum(GoDaddyProductType)
});

const zerosslConfigurationSchema = z
  .object({
    zerosslConnection: z.object({
      id: z.string().min(1, "ZeroSSL Connection is required"),
      name: z.string()
    }),
    dnsZones: z.array(dnsZoneItemSchema).max(ZEROSSL_MAX_DNS_ZONES).optional()
  })
  .superRefine((cfg, ctx) => {
    checkDuplicateDnsZones(cfg.dnsZones, ctx);
  });

export const schema = z.discriminatedUnion("type", [
  baseSchema.extend({
    type: z.literal(CaType.ACME),
    configuration: acmeConfigurationSchema
  }),
  baseSchema.extend({
    type: z.literal(CaType.AZURE_AD_CS),
    configuration: azureAdCsConfigurationSchema
  }),
  baseSchema.extend({
    type: z.literal(CaType.ADCS),
    configuration: adcsConfigurationSchema
  }),
  baseSchema.extend({
    type: z.literal(CaType.AWS_PCA),
    configuration: awsPcaConfigurationSchema
  }),
  baseSchema.extend({
    type: z.literal(CaType.GCP_CAS),
    configuration: gcpCasConfigurationSchema
  }),
  baseSchema.extend({
    type: z.literal(CaType.DIGICERT),
    configuration: digicertConfigurationSchema
  }),
  baseSchema.extend({
    type: z.literal(CaType.AWS_ACM_PUBLIC_CA),
    configuration: awsAcmPublicCaConfigurationSchema
  }),
  baseSchema.extend({
    type: z.literal(CaType.VENAFI_TPP),
    configuration: venafiTppConfigurationSchema
  }),
  baseSchema.extend({
    type: z.literal(CaType.GODADDY),
    configuration: godaddyConfigurationSchema
  }),
  baseSchema.extend({
    type: z.literal(CaType.ZEROSSL),
    configuration: zerosslConfigurationSchema
  })
]);

export type FormData = z.infer<typeof schema>;
