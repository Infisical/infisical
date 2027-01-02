import {
  blockLocalAndPrivateIpAddresses,
  isFQDN,
  isValidAzureAppConfigurationUrl,
  isValidAzureKeyVaultUrl
} from "./validate-url";

const { lookupMock } = vi.hoisted(() => ({ lookupMock: vi.fn() }));
vi.mock("node:dns/promises", () => ({ default: { lookup: lookupMock }, lookup: lookupMock }));
vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({}) }));

describe("blockLocalAndPrivateIpAddresses with IPv6 literals", () => {
  beforeEach(() => {
    lookupMock.mockReset();
    lookupMock.mockRejectedValue(new Error("getaddrinfo ENOTFOUND"));
  });

  test("accepts a public address without a DNS lookup", async () => {
    await expect(blockLocalAndPrivateIpAddresses("https://[2606:4700:4700::1111]:6443")).resolves.toEqual([
      "2606:4700:4700::1111"
    ]);
    expect(lookupMock).not.toHaveBeenCalled();
  });

  test.each(["https://[::1]:6443", "https://[fd00::1]", "https://[fe80::1]", "https://[::ffff:127.0.0.1]"])(
    "rejects the private address %s",
    async (url) => {
      await expect(blockLocalAndPrivateIpAddresses(url)).rejects.toThrow("Local IPs not allowed as URL");
    }
  );

  test("accepts a private address when internal IPs are allowed", async () => {
    await expect(blockLocalAndPrivateIpAddresses("https://[fd00::1]:6443", false, true)).resolves.toEqual(["fd00::1"]);
  });
});

describe("isFQDN", () => {
  test("Non wildcard", () => {
    expect(isFQDN("www.example.com")).toBeTruthy();
  });

  test("Wildcard", () => {
    expect(isFQDN("*.example.com", { allow_wildcard: true })).toBeTruthy();
  });

  test("Wildcard FQDN fails on option allow_wildcard false", () => {
    expect(isFQDN("*.example.com")).toBeFalsy();
  });
});

describe("isValidAzureKeyVaultUrl", () => {
  test.each([
    "https://my-vault.vault.azure.net",
    "https://my-vault.vault.azure.net/",
    "https://My-Vault.VAULT.AZURE.NET"
  ])("accepts legitimate Azure Key Vault URL: %s", (url) => {
    expect(isValidAzureKeyVaultUrl(url)).toBe(true);
  });

  test.each([
    "https://evil.com",
    "http://my-vault.vault.azure.net",
    "https://my-vault.vault.azure.net.evil.com",
    "https://evil.com/my-vault.vault.azure.net",
    "https://vault.azure.net.evil.com",
    "https://legit.vault.azure.net@evil.com",
    "https://vault-azure-net.evil.com",
    "ftp://my-vault.vault.azure.net",
    "not-a-url",
    "",
    // apex with no vault-name label is not a real data-plane endpoint
    "https://vault.azure.net",
    // empty vault-name label
    "https://.vault.azure.net",
    // custom port / path / query / fragment are not the data-plane base URL
    "https://my-vault.vault.azure.net:4443/foo",
    "https://my-vault.vault.azure.net:8443",
    "https://my-vault.vault.azure.net/certificates",
    "https://my-vault.vault.azure.net/?foo=bar",
    "https://my-vault.vault.azure.net/#frag",
    // embedded credentials
    "https://user:pass@my-vault.vault.azure.net",
    // multi-label prefix is not a valid vault name
    "https://foo.bar.vault.azure.net"
  ])("rejects non Azure Key Vault URL: %s", (url) => {
    expect(isValidAzureKeyVaultUrl(url)).toBe(false);
  });
});

describe("isValidAzureAppConfigurationUrl", () => {
  test.each([
    "https://my-store.azconfig.io",
    "https://My-Store.AZCONFIG.IO",
    "https://my-store.privatelink.azconfig.io"
  ])("accepts an App Configuration store endpoint: %s", (url) => {
    expect(isValidAzureAppConfigurationUrl(url)).toBe(true);
  });

  test.each([
    "https://evil.com",
    "http://my-store.azconfig.io",
    "https://my-store.azconfig.io.evil.com",
    "https://evil.com/my-store.azconfig.io",
    "https://my-store.azconfig.io@evil.com",
    "https://user:pass@my-store.azconfig.io",
    "https://my-store.azconfig.io:8443",
    "https://my-store.azconfig.io/",
    "https://my-store.azconfig.io/kv",
    "https://my-store.azconfig.io?label=.azconfig.io",
    "https://my-store.azconfig.io?",
    "https://my-store.azconfig.io#",
    "https://azconfig.io",
    "https://foo.bar.azconfig.io",
    "not-a-url",
    ""
  ])("rejects anything else: %s", (url) => {
    expect(isValidAzureAppConfigurationUrl(url)).toBe(false);
  });
});
