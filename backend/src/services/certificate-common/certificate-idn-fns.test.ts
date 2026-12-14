import { describe, expect, it } from "vitest";

import { BadRequestError } from "@app/lib/errors";

import { CertSubjectAlternativeNameType } from "./certificate-constants";
import {
  assertCsrNamesAreAscii,
  withAsciiDomainComponents,
  toAsciiDomainComponents,
  toAsciiSanPattern,
  nonAsciiDomainComponentError,
  nonAsciiSanError,
  toAsciiSans,
  toUnicodeSanPattern,
  toUnicodeSanValue
} from "./certificate-idn-fns";

const san = (type: CertSubjectAlternativeNameType, value: string) => ({ type, value });

describe("toAsciiSans", () => {
  it("converts internationalized names to the form they are signed in", () => {
    expect(
      toAsciiSans([
        san(CertSubjectAlternativeNameType.DNS_NAME, "bücher.example"),
        san(CertSubjectAlternativeNameType.EMAIL, "ops@bücher.example"),
        san(CertSubjectAlternativeNameType.URI, "https://bücher.example/päth?q=ü")
      ])
    ).toEqual([
      san(CertSubjectAlternativeNameType.DNS_NAME, "xn--bcher-kva.example"),
      san(CertSubjectAlternativeNameType.EMAIL, "ops@xn--bcher-kva.example"),
      san(CertSubjectAlternativeNameType.URI, "https://xn--bcher-kva.example/p%C3%A4th?q=%C3%BC")
    ]);
  });

  it("leaves ASCII names and other SAN types as given, including their case", () => {
    const sans = [
      san(CertSubjectAlternativeNameType.DNS_NAME, "API.Example.com"),
      san(CertSubjectAlternativeNameType.IP_ADDRESS, "10.0.0.1"),
      san(CertSubjectAlternativeNameType.URI, "spiffe://Example/Workload")
    ];
    expect(toAsciiSans(sans)).toEqual(sans);
  });

  it("refuses an email whose username is non-ASCII", () => {
    expect(() => toAsciiSans([san(CertSubjectAlternativeNameType.EMAIL, "jürgen@example.com")])).toThrow(
      BadRequestError
    );
  });

  it("converts a numeric label as a domain label, not an IPv4 address", () => {
    expect(toAsciiSans([san(CertSubjectAlternativeNameType.DNS_NAME, "１２３")])).toEqual([
      san(CertSubjectAlternativeNameType.DNS_NAME, "123")
    ]);
    expect(toAsciiSans([san(CertSubjectAlternativeNameType.DNS_NAME, "bücher.１２３")])).toEqual([
      san(CertSubjectAlternativeNameType.DNS_NAME, "xn--bcher-kva.123")
    ]);
  });

  it.each(["bücher.example/path", "bücher.example?q", "bücher.example#x", "bücher.example\\x", "bü\tcher.example"])(
    "refuses %j rather than converting only part of it",
    (value) => {
      expect(() => toAsciiSans([san(CertSubjectAlternativeNameType.DNS_NAME, value)])).toThrow(BadRequestError);
    }
  );

  it("refuses names that outgrow the request limits once converted", () => {
    const label = Array.from({ length: 40 }, (_, index) => String.fromCodePoint(0x4e00 + index * 37)).join("");
    expect(() =>
      toAsciiSans([san(CertSubjectAlternativeNameType.DNS_NAME, `${label}.${label}.${label}.example`)])
    ).toThrow(
      "SAN value cannot exceed 255 characters once internationalized domain names are written in punycode (xn--)."
    );
  });

  it("refuses a name punycode can't represent", () => {
    expect(() => toAsciiSans([san(CertSubjectAlternativeNameType.DNS_NAME, "bü cher.example")])).toThrow(
      BadRequestError
    );
  });

  it("writes IP addresses in their standard spelling", () => {
    expect(
      toAsciiSans([
        san(CertSubjectAlternativeNameType.IP_ADDRESS, "010.000.000.001"),
        san(CertSubjectAlternativeNameType.IP_ADDRESS, "2001:db8::99.0.0.1"),
        san(CertSubjectAlternativeNameType.IP_ADDRESS, "2001:DB8:0:0:0:0:1.2.3.4")
      ])
    ).toEqual([
      san(CertSubjectAlternativeNameType.IP_ADDRESS, "10.0.0.1"),
      san(CertSubjectAlternativeNameType.IP_ADDRESS, "2001:db8::6300:1"),
      san(CertSubjectAlternativeNameType.IP_ADDRESS, "2001:db8::102:304")
    ]);
  });

  it.each(["2001:db8::99zz", "2001:db8::0x99", "fe80::1%eth0", "300.0.0.1", "10.0.0.0/8", "example.com"])(
    "refuses the IP address SAN %j",
    (value) => {
      expect(() => toAsciiSans([san(CertSubjectAlternativeNameType.IP_ADDRESS, value)])).toThrow(BadRequestError);
    }
  );
});

describe("toAsciiDomainComponents", () => {
  it("converts each component", () => {
    expect(toAsciiDomainComponents(["bücher", "example"])).toEqual(["xn--bcher-kva", "example"]);
  });

  it("keeps a numeric component one component", () => {
    expect(toAsciiDomainComponents(["１２３"])).toEqual(["123"]);
  });
});

describe("withAsciiDomainComponents", () => {
  it("converts a profile's Unicode default domain components and leaves a request without them alone", () => {
    expect(withAsciiDomainComponents({ commonName: "a", domainComponents: ["bücher", "de"] })).toEqual({
      commonName: "a",
      domainComponents: ["xn--bcher-kva", "de"]
    });
    const request: { commonName: string; domainComponents?: string[] } = { commonName: "a" };
    expect(withAsciiDomainComponents(request)).toBe(request);
  });
});

describe("assertCsrNamesAreAscii", () => {
  it("refuses non-ASCII DNS SANs and domain components, naming the punycode form", () => {
    expect(() =>
      assertCsrNamesAreAscii({
        subjectAlternativeNames: [san(CertSubjectAlternativeNameType.DNS_NAME, "bücher.example")],
        domainComponents: ["bücher"]
      })
    ).toThrow("'bücher.example' (use 'xn--bcher-kva.example'), 'bücher' (use 'xn--bcher-kva')");
  });

  it("tells the caller to use an ASCII email username when no punycode form exists", () => {
    expect(() =>
      assertCsrNamesAreAscii({
        subjectAlternativeNames: [san(CertSubjectAlternativeNameType.EMAIL, "josé@example.com")],
        domainComponents: []
      })
    ).toThrow(
      "The certificate signing request has names with non-ASCII characters: 'josé@example.com'. Generate the request again with domain names in punycode (xn--) and email usernames in ASCII."
    );
  });

  it("reads UTF-8 bytes in an IA5 name as UTF-8, naming each name once", () => {
    const utf8BytesAsLatin1 = Buffer.from("ops@münchen.example", "utf8").toString("latin1");
    expect(() =>
      assertCsrNamesAreAscii({
        subjectAlternativeNames: [
          san(CertSubjectAlternativeNameType.DNS_NAME, utf8BytesAsLatin1),
          san(CertSubjectAlternativeNameType.EMAIL, utf8BytesAsLatin1)
        ],
        domainComponents: []
      })
    ).toThrow(
      "The certificate signing request has names with non-ASCII characters: 'ops@münchen.example' (use 'ops@xn--mnchen-3ya.example'). Generate"
    );
  });

  it("accepts ASCII names and non-ASCII outside IA5String types", () => {
    expect(() =>
      assertCsrNamesAreAscii({
        subjectAlternativeNames: [
          san(CertSubjectAlternativeNameType.DNS_NAME, "xn--bcher-kva.example"),
          san(CertSubjectAlternativeNameType.UPN, "jürgen@example.com")
        ],
        domainComponents: ["example"]
      })
    ).not.toThrow();
  });
});

describe("policy patterns", () => {
  it("converts Unicode labels and keeps wildcards", () => {
    expect(toAsciiSanPattern(CertSubjectAlternativeNameType.DNS_NAME, "*.bücher.example")).toBe(
      "*.xn--bcher-kva.example"
    );
    expect(toAsciiSanPattern(CertSubjectAlternativeNameType.EMAIL, "*@bücher.example")).toBe("*@xn--bcher-kva.example");
    expect(toAsciiSanPattern(CertSubjectAlternativeNameType.IP_ADDRESS, "ü")).toBe("ü");
    expect(toAsciiSanPattern(CertSubjectAlternativeNameType.DNS_NAME, "bücher")).toBe("xn--bcher-kva");
  });

  it("keeps a Unicode label holding a wildcard as written", () => {
    expect(toAsciiSanPattern(CertSubjectAlternativeNameType.DNS_NAME, "bücher*.example")).toBe("bücher*.example");
    expect(toAsciiSanPattern(CertSubjectAlternativeNameType.URI, "https://bücher*.example/x")).toBe(
      "https://bücher*.example/x"
    );
  });

  it("converts a numeric Unicode label the same way as the request it matches", () => {
    expect(toAsciiSanPattern(CertSubjectAlternativeNameType.DNS_NAME, "*.１２３.example")).toBe("*.123.example");
  });

  it("maps separators, accents and full-width characters before keeping a wildcard label", () => {
    expect(toAsciiSanPattern(CertSubjectAlternativeNameType.DNS_NAME, "*\u3002b\u00fccher\uff0eexample")).toBe(
      "*.xn--bcher-kva.example"
    );
    expect(toAsciiSanPattern(CertSubjectAlternativeNameType.DNS_NAME, "x*e\u0301.example")).toBe("x*\u00e9.example");
    expect(toUnicodeSanPattern(CertSubjectAlternativeNameType.DNS_NAME, "x*e\u0301\u3002\uff11\uff12\uff13")).toBe(
      "x*\u00e9.123"
    );
    expect(toUnicodeSanPattern(CertSubjectAlternativeNameType.EMAIL, "*@x*e\u0301\u3002example")).toBe(
      "*@x*\u00e9.example"
    );
  });

  it("percent-encodes a URI pattern's path but keeps its host as written", () => {
    expect(toUnicodeSanPattern(CertSubjectAlternativeNameType.URI, "https://bücher*.example/bücher")).toBe(
      "https://bücher*.example/b%C3%BCcher"
    );
    expect(toUnicodeSanPattern(CertSubjectAlternativeNameType.DNS_NAME, "bücher*.example")).toBe("bücher*.example");
  });

  it("spells punycode domain labels in Unicode", () => {
    expect(toUnicodeSanValue(CertSubjectAlternativeNameType.DNS_NAME, "xn--bcher-shop-9db.example")).toBe(
      "bücher-shop.example"
    );
    expect(toUnicodeSanValue(CertSubjectAlternativeNameType.EMAIL, "ops@xn--bcher-kva.example")).toBe(
      "ops@bücher.example"
    );
    expect(toUnicodeSanValue(CertSubjectAlternativeNameType.URI, "https://xn--bcher-kva.example/p%C3%BC")).toBe(
      "https://bücher.example/p%C3%BC"
    );
    expect(toUnicodeSanValue(CertSubjectAlternativeNameType.DNS_NAME, "xn--bcher-kva.123")).toBe("bücher.123");
    expect(toUnicodeSanValue(CertSubjectAlternativeNameType.DNS_NAME, "API.Example.com")).toBe("API.Example.com");
  });
});

describe("stored non-ASCII names", () => {
  it("names the punycode form to issue again with", () => {
    expect(nonAsciiSanError(CertSubjectAlternativeNameType.DNS_NAME, "bücher.example").message).toBe(
      "The SAN 'bücher.example' has non-ASCII characters, which a certificate can't carry. Issue the certificate again with it in punycode: 'xn--bcher-kva.example'."
    );
    expect(nonAsciiDomainComponentError("bücher").message).toBe(
      "The domain component 'bücher' has non-ASCII characters, which a certificate can't carry. Issue the certificate again with it in punycode: 'xn--bcher-kva'."
    );
  });

  it("asks for an ASCII email username when the name has no punycode form", () => {
    expect(nonAsciiSanError(CertSubjectAlternativeNameType.EMAIL, "josé@example.com").message).toBe(
      "The SAN 'josé@example.com' has non-ASCII characters, which a certificate can't carry. Issue the certificate again with domain names in punycode (xn--) and email usernames in ASCII."
    );
  });
});
