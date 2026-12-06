import { RedirectUri } from "./redirect-uri";

describe("RedirectUri.isPermitted", () => {
  test.each([
    ["https for any host", "https://coder.example.com/callback", true],
    ["http for localhost", "http://localhost:3000/callback", true],
    ["http for 127.0.0.1", "http://127.0.0.1:8080/callback", true],
    ["http for IPv6 loopback", "http://[::1]:8080/callback", true],
    ["http for a non-loopback host", "http://coder.example.com/callback", false],
    ["http for a host that merely contains localhost", "http://localhost.evil.com/callback", false],
    ["ftp", "ftp://localhost/callback", false],
    // eslint-disable-next-line no-script-url
    ["a javascript URI", "javascript:alert(1)", false]
  ])("should answer for %s", (_case, uri, expected) => {
    // Action
    const parsed = RedirectUri.parse(uri);

    // Assert
    expect(parsed?.isPermitted).toBe(expected);
  });

  test("should not parse a malformed URI", () => {
    expect(RedirectUri.parse("not a url")).toBeNull();
  });
});

describe("RedirectUri.isRegisteredIn", () => {
  test("should match the exact URI", () => {
    expect(
      RedirectUri.isRegisteredIn(
        ["https://coder.example.com/external-auth/infisical/callback"],
        "https://coder.example.com/external-auth/infisical/callback"
      )
    ).toBe(true);
  });

  test("should match the URL-normalized URI", () => {
    expect(RedirectUri.isRegisteredIn(["https://coder.example.com"], "https://coder.example.com/")).toBe(true);
  });

  test("should refuse an unregistered URI", () => {
    expect(
      RedirectUri.isRegisteredIn(
        ["https://coder.example.com/external-auth/infisical/callback"],
        "https://evil.example.com/callback"
      )
    ).toBe(false);
  });

  test("should refuse a URI with extra path segments", () => {
    expect(
      RedirectUri.isRegisteredIn(
        ["https://coder.example.com/external-auth"],
        "https://coder.example.com/external-auth/other"
      )
    ).toBe(false);
  });

  test("should match a loopback URI on any port", () => {
    expect(RedirectUri.isRegisteredIn(["http://localhost/callback"], "http://localhost:53682/callback")).toBe(true);
    expect(RedirectUri.isRegisteredIn(["http://127.0.0.1:3000/callback"], "http://127.0.0.1:4000/callback")).toBe(true);
  });

  test("should still match the path of a loopback URI exactly", () => {
    expect(RedirectUri.isRegisteredIn(["http://localhost/callback"], "http://localhost:53682/other")).toBe(false);
  });

  test("should match an https URI on its registered port only", () => {
    expect(
      RedirectUri.isRegisteredIn(["https://app.example.com/callback"], "https://app.example.com:8443/callback")
    ).toBe(false);
  });

  test("should refuse a candidate that is not a URL, unless it is registered verbatim", () => {
    expect(RedirectUri.isRegisteredIn(["https://app.example.com/callback"], "not a url")).toBe(false);
    expect(RedirectUri.isRegisteredIn(["not a url"], "not a url")).toBe(true);
  });
});
