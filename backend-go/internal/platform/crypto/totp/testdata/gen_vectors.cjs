// Generates otplib_vectors.json from the otplib version the TS backend uses.
// Run from backend/: node ../backend-go/internal/platform/crypto/totp/testdata/gen_vectors.cjs
const path = require("node:path");
const fs = require("node:fs");
const { authenticator } = require(path.join(process.cwd(), "node_modules/otplib"));

const secrets = [
  "JBSWY3DPEHPK3PXP",
  "jbswy3dpehpk3pxp",
  "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
  "MFRGG",
  "MFRGGZDF",
  "MFRGGZDFMZTWQ2LK",
  "MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43UOV3HO6DZPIYTEMZUGU3DOOBZ",
  "JBSW Y3DP-EHPK 3PXP",
  "JBSWY3DP0189",
  "JBSWY3DP====",
  "A",
  ""
];
const epochs = [0, 59000, 1111111109000, 1234567890000, 1767345123456, 2000000000000, 20000000000000];
const variants = [
  {},
  { digits: 8 },
  { algorithm: "sha256" },
  { algorithm: "sha512", digits: 8, step: 60 },
  { step: 45 }
];

const tokens = [];
for (const secret of secrets) {
  for (const epoch of epochs) {
    for (const variant of variants) {
      const instance = authenticator.clone();
      instance.options = { ...variant, epoch };
      const options = instance.allOptions();
      tokens.push({
        secret,
        epoch,
        digits: options.digits,
        algorithm: options.algorithm,
        step: options.step,
        token: instance.generate(secret),
        timeRemaining: instance.timeRemaining()
      });
    }
  }
}

const invalidSecrets = ["JBSWY3DP\u00e9", "JBSWY3DP~\u0080"].map((secret) => {
  try {
    authenticator.generate(secret);
    return { secret, error: null };
  } catch (err) {
    return { secret, error: err.message };
  }
});

const verifyEpoch = 1767345123456;
const verifySecret = "JBSWY3DPEHPK3PXP";
const at = (epoch, options = {}) => {
  const instance = authenticator.clone();
  instance.options = { window: 1, ...options, epoch };
  return instance;
};
const current = at(verifyEpoch).generate(verifySecret);
const candidates = [
  current,
  at(verifyEpoch - 30000).generate(verifySecret),
  at(verifyEpoch + 30000).generate(verifySecret),
  at(verifyEpoch - 60000).generate(verifySecret),
  at(verifyEpoch + 60000).generate(verifySecret),
  ` ${current}`,
  `${current} `,
  current.slice(1),
  `0${current}`,
  "",
  "abcdef",
  "12345a",
  `${current}\n`
];
const verifications = [];
for (const window of [0, 1]) {
  for (const token of candidates) {
    verifications.push({
      secret: verifySecret,
      epoch: verifyEpoch,
      window,
      token,
      valid: at(verifyEpoch, { window }).verify({ token, secret: verifySecret })
    });
  }
}

const keyURIs = [
  ["alice@example.com", "Infisical"],
  ["user name+tag@example.com", "Infisical"],
  ["üser/ñame?&=#", "My Org: Prod & Co"],
  ["a'b(c)d*e!f~g", "Infisical"],
  ["", "Infisical"]
].map(([accountName, issuer]) => ({
  accountName,
  issuer,
  secret: verifySecret,
  uri: authenticator.keyuri(accountName, issuer, verifySecret)
}));

const generatedSecrets = Array.from({ length: 50 }, () => authenticator.generateSecret());

fs.writeFileSync(
  path.join(__dirname, "otplib_vectors.json"),
  `${JSON.stringify({ tokens, invalidSecrets, verifications, keyURIs, generatedSecrets }, null, 1)}\n`
);
