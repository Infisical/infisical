import RE2 from "re2";

import {
  TGatewayConnectionService,
  TGatewayReadService,
  TGatewayRoutingService
} from "@app/domains/platform/gateway/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { BadRequestError } from "@app/lib/errors";
import { ADCS_DISPOSITION_ISSUED, AdcsEnrollResult, describeAdcsDisposition } from "@app/lib/gateway-v2/adcs-rpc";
import { logger } from "@app/lib/logger";
import { executeAdcsGatewayOperation, resolveAdcsCaName } from "@app/services/app-connection/adcs";
import { TAppConnectionDALFactory } from "@app/services/app-connection/app-connection-dal";

import { getAdcsConnectionCredentials } from "../adcs/adcs-connection-credentials";

const RE_CSR_BEGIN = new RE2("-----BEGIN CERTIFICATE REQUEST-----", "g");
const RE_CSR_END = new RE2("-----END CERTIFICATE REQUEST-----", "g");
const RE_CSR_NEWLINES = new RE2("\\s", "g");
const RE_CRLF_NORMALIZE = new RE2("\\r\\n?", "g");

type TAdcsNativeGatewayDeps = {
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId">;
  gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
  gatewayReadService: Pick<TGatewayReadService, "getGatewayById">;
};

/**
 * Submits the intermediate CA's CSR to a native AD CS over the gateway (MS-WCCE)
 * and returns the issued certificate plus its chain. The caName is discovered from
 * the CA host when not supplied so the gateway call happens before any DB write.
 */
export const submitCsrToNativeAdcs = async (
  params: {
    appConnectionId: string;
    csr: string;
    template: string;
    caName?: string;
  },
  deps: TAdcsNativeGatewayDeps & {
    appConnectionDAL: Pick<TAppConnectionDALFactory, "findById">;
    kmsDataKeyService: TKmsDataKeyService;
  }
): Promise<{ certificate: string; certificateChain: string }> => {
  const { appConnectionId, csr, template } = params;
  const { appConnectionDAL, kmsDataKeyService, gatewayConnectionService, gatewayRoutingService, gatewayReadService } =
    deps;

  const adcsConnection = await getAdcsConnectionCredentials(appConnectionId, appConnectionDAL, kmsDataKeyService);

  const resolvedCaName = await resolveAdcsCaName(params.caName, async () => adcsConnection, {
    gatewayConnectionService,
    gatewayRoutingService,
    gatewayReadService
  });

  // MS-WCCE expects the CSR as base64-encoded DER PKCS#10.
  const csrDerBase64 = csr.replace(RE_CSR_BEGIN, "").replace(RE_CSR_END, "").replace(RE_CSR_NEWLINES, "");

  const enrollResult = await executeAdcsGatewayOperation<AdcsEnrollResult>(
    {
      ...adcsConnection,
      endpoint: "/v1/enroll",
      caName: resolvedCaName,
      params: { template: template.trim(), csr: csrDerBase64 }
    },
    { gatewayConnectionService, gatewayRoutingService, gatewayReadService }
  );

  if (enrollResult.disposition !== ADCS_DISPOSITION_ISSUED || !enrollResult.certificatePem) {
    throw new BadRequestError({
      message: describeAdcsDisposition(enrollResult.disposition, {
        requestId: enrollResult.requestId,
        dispositionMessage: enrollResult.dispositionMessage,
        hresult: enrollResult.hresult
      })
    });
  }

  logger.info({ requestId: enrollResult.requestId }, "ADCS native signing: intermediate CA certificate issued");

  const certificate = enrollResult.certificatePem.replace(RE_CRLF_NORMALIZE, "\n").trim();
  const certificateChain = (enrollResult.chainPem || "").replace(RE_CRLF_NORMALIZE, "\n").trim();

  return { certificate, certificateChain };
};
