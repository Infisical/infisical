import { TReadOptions } from "@app/domains/lib/data-access";

import { TCertManagerInstanceCounts, TCertManagerInstanceCountService } from "../services/instance-count/service";

export class FakeCertManagerInstanceCountService implements TCertManagerInstanceCountService {
  counts: TCertManagerInstanceCounts = {
    certificateAuthorities: 0,
    certificates: 0,
    certificatePolicies: 0,
    certificateProfiles: 0,
    pkiApplications: 0,
    pkiSyncs: 0,
    pkiSyncBreakdown: {},
    pkiDiscoveryConfigs: 0,
    pkiAlerts: 0,
    pkiEnrollmentMethods: 0,
    pkiEnrollmentMethodBreakdown: {}
  };

  lastOptions?: TReadOptions;

  async getInstanceCounts(options?: TReadOptions) {
    this.lastOptions = options;
    return this.counts;
  }
}
