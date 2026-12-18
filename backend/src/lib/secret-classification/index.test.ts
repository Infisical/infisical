import { generateKeyPairSync } from "node:crypto";

import RE2 from "re2";
import { describe, expect, test } from "vitest";

import { CLASSIFICATION_RULES } from "./classification-rules";
import { classifySecretValue } from "./index";

const GCP_SERVICE_ACCOUNT = JSON.stringify({
  type: "service_account",
  project_id: "acme",
  private_key: [
    "-----BEGIN",
    "PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END",
    "PRIVATE KEY-----\n"
  ].join(" "),
  client_email: "svc@acme.iam.gserviceaccount.com",
  auth_provider_x509_cert_url: "https://www.googleapis.com/oauth2/v1/certs"
});

// Assembled at runtime so the source holds no literal that a secret scanner reads as a live credential.
const fake = (...parts: string[]) => parts.join("");
const STRIPE_KEY = fake("sk_", "live_", "4eC39HqLyjWDarjtT1zdp7dc");

describe("classifySecretValue", () => {
  test("should compile every rule", () => {
    CLASSIFICATION_RULES.forEach((rule) => {
      expect(() => new RE2(rule.regex), rule.id).not.toThrow();
      expect(rule.keywords.length, rule.id).toBeGreaterThan(0);
    });
  });

  test.each([
    [STRIPE_KEY, "stripe-access-token"],
    [fake("AKIA", "Q3EGRIPB7XWH2LMN"), "aws-access-token"],
    [fake("glpat", "-x7Kp2mQ9vLr4TzBn8WcD"), "gitlab-pat"],
    [fake("sk-or", "-v1-", "a1b2c3d4e5f60718".repeat(4)), "openrouter-api-key"],
    [fake("da", "pi", "a1b2c3d4e5f60718".repeat(2)), "databricks-api-token"],
    [fake("sb_", "secret_", "x7Kp2mQ9vLr4TzBn8WcDf3GhJ5sYu1A"), "supabase-project-api-key"],
    [fake("abc8", "Q~", "x7Kp2mQ9vLr4TzBn8WcDf3GhJ5sYu1AeRt"), "azure-ad-client-secret"],
    [fake("fw", "_x7Kp2mQ9vLr4TzBn8WcDf3Gh"), "fireworks-api-key"],
    [GCP_SERVICE_ACCOUNT, "gcp-service-account"],
    [
      fake("Endpoint=https://aaa.azconfig.io;Id=aaaa;", "Secret=", "x7Kp2mQ9vLr4TzBn8WcDf3GhJ5sYu1AeRt0Zq6Mv"),
      "azure-app-configuration-connection-string"
    ],
    ["postgres://app:s3cr3t@db.internal:5432/app", "postgres-connection-string"],
    ["jdbc:postgresql://db.internal:5432/app?user=app&password=s3cr3t", "postgres-connection-string"],
    ["mysql://app:s3cr3t@db.internal:3306/app", "mysql-connection-string"],
    ["jdbc:sqlserver://db.internal:1433;user=app;password=s3cr3t", "mssql-connection-string"],
    ["jdbc:oracle:thin:app/s3cr3t@db.internal:1521:ORCL", "oracle-connection-string"],
    [fake("mongodb+srv://app:", "x7Kp2mQ9vLr4TzBn", "@cluster0.mongodb.net/app"), "mongodb-connection-string"],
    ["rediss://:s3cr3t@cache.internal:6379", "redis-connection-string"],
    ["clickhouse://app:s3cr3t@ch.internal:9000/app", "clickhouse-connection-string"],
    [`  ${STRIPE_KEY}\n`, "stripe-access-token"]
  ])("should classify %s as %s", (value, type) => {
    expect(classifySecretValue(value)).toBe(type);
  });

  test("should classify a full-size 4096-bit private key, alone and inside a GCP service account JSON", () => {
    const privateKey = generateKeyPairSync("rsa", { modulusLength: 4096 })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    const serviceAccount = JSON.stringify(
      {
        type: "service_account",
        project_id: "acme-prod-123456",
        private_key_id: "0f".repeat(20),
        private_key: privateKey,
        client_email: "deployer@acme-prod-123456.iam.gserviceaccount.com",
        client_id: "109876543210987654321",
        auth_uri: "https://accounts.google.com/o/oauth2/auth",
        token_uri: "https://oauth2.googleapis.com/token",
        auth_provider_x509_cert_url: "https://www.googleapis.com/oauth2/v1/certs",
        client_x509_cert_url:
          "https://www.googleapis.com/robot/v1/metadata/x509/deployer%40acme-prod-123456.iam.gserviceaccount.com"
      },
      null,
      2
    );

    expect(classifySecretValue(privateKey)).toBe("private-key");
    expect(classifySecretValue(serviceAccount)).toBe("gcp-service-account");
  }, 30_000);

  test.each([
    ["an empty value", ""],
    ["a plain password", "correct horse battery staple"],
    ["a test key", fake("sk_", "test_", "4eC39HqLyjWDarjtT1zdp7dc")],
    ["a credential inside a larger value", JSON.stringify({ stripe: STRIPE_KEY })],
    ["a connection string without a password", "postgres://db.internal:5432/app"],
    ["a placeholder with no entropy", fake("AKIA", "A".repeat(16))],
    ["a value over the size limit", fake("sk_", "live_", "a1B2".repeat(3000))]
  ])("should not classify %s", (_name, value) => {
    expect(classifySecretValue(value)).toBeNull();
  });
});
