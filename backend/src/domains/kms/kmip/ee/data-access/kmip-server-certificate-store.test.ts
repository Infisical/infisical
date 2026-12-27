import {
  describeKmipServerCertificateStoreContract,
  inMemoryKmipServerCertificateStoreFixture
} from "../testing/kmip-server-certificate-store-contract";

describeKmipServerCertificateStoreContract("in memory", inMemoryKmipServerCertificateStoreFixture);
