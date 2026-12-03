import * as x509 from "@peculiar/x509";

// Same output as constructPemChainFromCerts in services/certificate, which a domain cannot import.
export const constructPemChain = (certificates: x509.X509Certificate[]) =>
  certificates
    .map((certificate) => certificate.toString("pem"))
    .join("\n")
    .trim();
