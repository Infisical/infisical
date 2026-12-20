import { isValidCidr } from "./index";

describe("isValidCidr", () => {
  test.each(["10.0.0.0/8", "192.168.1.1/24", "0.0.0.0/0", "2001:db8::/32", "::1/128"])("accepts %s", (cidr) => {
    expect(isValidCidr(cidr)).toBe(true);
  });

  test.each([
    "10.0.0.0/8abc",
    "10.0.0.0/8/9",
    "10.0.0.0/",
    "10.0.0.0/+8",
    "10.0.0.0/ 8",
    "10.0.0.0/33",
    "2001:db8::/129"
  ])("rejects %s", (cidr) => {
    expect(isValidCidr(cidr)).toBe(false);
  });
});
