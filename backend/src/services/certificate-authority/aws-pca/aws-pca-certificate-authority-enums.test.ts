import { CA_KEY_ALGORITHM_TO_SIGNING_ALGORITHM_MAP } from "./aws-pca-certificate-authority-enums";

describe("AWS PCA signing algorithms", () => {
  test.each(["ML_DSA_44", "ML_DSA_65", "ML_DSA_87"])("uses %s to sign with a matching CA key", (algorithm) => {
    expect(CA_KEY_ALGORITHM_TO_SIGNING_ALGORITHM_MAP[algorithm]).toBe(algorithm);
  });
});
