import * as x509 from "@peculiar/x509";
import { describe, expect, it } from "vitest";

import { BadRequestError } from "@app/lib/errors";

import { createDistinguishedName, extractDnParts } from "./distinguished-name";

describe("createDistinguishedName", () => {
  it("should build a DN with only the standard attributes", () => {
    const dn = createDistinguishedName({ commonName: "example.com", organization: "Acme" });
    expect(dn.toString()).toBe("O=Acme, CN=example.com");
  });

  it("should encode the domain component chain root first, ahead of the other attributes", () => {
    const dn = createDistinguishedName({
      commonName: "auth-AD-MANAGER02-CA",
      domainComponents: ["app", "example", "auth"]
    });
    expect(dn.toString()).toBe("DC=auth, DC=example, DC=app, CN=auth-AD-MANAGER02-CA");
  });

  it("should skip empty domain component values", () => {
    const dn = createDistinguishedName({
      commonName: "host",
      domainComponents: ["app", "", "auth"]
    });
    expect(dn.toString()).toBe("DC=auth, DC=app, CN=host");
  });

  it("should omit DC RDNs when no domain components are provided", () => {
    const dn = createDistinguishedName({ commonName: "host" });
    expect(dn.toString()).toBe("CN=host");
  });

  it("should keep a value starting with # literal instead of decoding it as DER", () => {
    const hexDerOfWildcard = "#0c0d2a2e6578616d706c652e636f6d";
    const dn = createDistinguishedName({ commonName: hexDerOfWildcard, organization: "#Acme" });
    const encoded = new x509.Name(dn.toArrayBuffer());
    expect(encoded.getField("CN")).toEqual([hexDerOfWildcard]);
    expect(encoded.getField("O")).toEqual(["#Acme"]);
  });
});

describe("createDistinguishedName encoding", () => {
  // The encoding signing used before: the DN text createDistinguishedName returned, parsed again.
  const legacyEncoding = (parts: Record<string, string>) => {
    const jsonName = Object.entries(parts).map(([type, value]) => ({
      [type]: [value.startsWith("#") ? `\\${value}` : value]
    }));
    return Buffer.from(new x509.Name(new x509.Name(jsonName).toString()).toArrayBuffer()).toString("hex");
  };
  const encode = (name: x509.Name) => Buffer.from(name.toArrayBuffer()).toString("hex");

  it.each([
    [{ CN: "api.example.com" }, { commonName: "api.example.com" }],
    [
      { O: "Acme, Inc.", CN: "host" },
      { organization: "Acme, Inc.", commonName: "host" }
    ],
    [
      { O: "Acme\\, Inc.", CN: "host" },
      { organization: "Acme\\, Inc.", commonName: "host" }
    ],
    [
      { O: '"Acme, Inc."', CN: "host" },
      { organization: '"Acme, Inc."', commonName: "host" }
    ],
    [
      { O: "Société Générale", CN: "host" },
      { organization: "Société Générale", commonName: "host" }
    ],
    [
      { C: "US", ST: "California", L: "San Francisco" },
      { country: "US", province: "California", locality: "San Francisco" }
    ],
    [
      { DC: "com", CN: "host" },
      { domainComponents: ["com"], commonName: "host" }
    ],
    [
      { OU: "a+b=c;d<e>", CN: "host" },
      { ou: "a+b=c;d<e>", commonName: "host" }
    ]
  ])("encodes ordinary values as signing did before (%o)", (legacyParts, parts) => {
    expect(encode(createDistinguishedName(parts))).toBe(legacyEncoding(legacyParts));
  });

  it("keeps an escaped payload inside one attribute instead of adding a second common name", () => {
    const name = new x509.Name(
      createDistinguishedName({
        organization: "Org\\0a\\0aCN=#0c0d2a2e6578616d706c652e636f6d",
        commonName: "host"
      }).toArrayBuffer()
    );

    expect(name.getField("CN")).toEqual(["host"]);
    expect(name.getField("O")).toEqual(["Org\n\nCN=#0c0d2a2e6578616d706c652e636f6d"]);
  });

  it("refuses a non-ASCII domain component, which IA5String can't carry", () => {
    expect(() => createDistinguishedName({ commonName: "host", domainComponents: ["bücher"] })).toThrow(
      BadRequestError
    );
  });
});

describe("extractDnParts", () => {
  const parse = (dn: string) => extractDnParts(new x509.Name(dn));

  it("should read a root-first chain in display order", () => {
    expect(parse("DC=com, DC=example, DC=corp, CN=host").domainComponents).toEqual(["corp", "example", "com"]);
  });

  it("should read a chain encoded leaf first as the chain those bytes denote", () => {
    expect(parse("CN=host, DC=corp, DC=example, DC=com").domainComponents).toEqual(["com", "example", "corp"]);
  });

  it("should read a chain carrying no other attributes as root first", () => {
    expect(parse("DC=com, DC=example, DC=corp").domainComponents).toEqual(["corp", "example", "com"]);
  });

  it("should read a chain sitting before the organization attributes as root first", () => {
    expect(parse("DC=com, DC=corp, O=Acme, OU=Eng").domainComponents).toEqual(["corp", "com"]);
  });

  it("should read a single component the same either way", () => {
    expect(parse("DC=com, CN=host").domainComponents).toEqual(["com"]);
    expect(parse("CN=host, DC=com").domainComponents).toEqual(["com"]);
  });

  it("should round-trip a chain through createDistinguishedName", () => {
    const domainComponents = ["corp", "example", "com"];
    expect(
      parse(createDistinguishedName({ commonName: "host", domainComponents }).toString()).domainComponents
    ).toEqual(domainComponents);
  });

  it("should leave domain components undefined when the DN carries none", () => {
    expect(parse("CN=host, O=Acme").domainComponents).toBeUndefined();
  });

  it("should read the remaining attributes alongside the chain", () => {
    const parts = parse("DC=com, DC=corp, O=Acme, OU=Eng, CN=host");
    expect(parts.commonName).toBe("host");
    expect(parts.organization).toBe("Acme");
    expect(parts.ou).toBe("Eng");
    expect(parts.domainComponents).toEqual(["corp", "com"]);
  });
});
