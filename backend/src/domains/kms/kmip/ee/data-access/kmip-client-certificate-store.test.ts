import {
  describeKmipClientCertificateStoreContract,
  inMemoryKmipClientCertificateStoreFixture
} from "../testing/kmip-client-certificate-store-contract";

describeKmipClientCertificateStoreContract("in memory", inMemoryKmipClientCertificateStoreFixture);
