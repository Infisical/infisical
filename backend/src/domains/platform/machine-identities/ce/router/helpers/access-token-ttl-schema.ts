export const TTL_EXCEEDS_MAX_TTL_MESSAGE = "Access Token TTL cannot be greater than Access Token Max TTL.";

// A max TTL of 0 means no limit.
export const isTtlWithinMaxTtl = (val: { accessTokenTTL: number; accessTokenMaxTTL: number }) =>
  val.accessTokenMaxTTL === 0 || val.accessTokenTTL <= val.accessTokenMaxTTL;

// An update may send either TTL alone; the service checks the pair against the stored config.
export const isOptionalTtlWithinMaxTtl = (val: { accessTokenTTL?: number; accessTokenMaxTTL?: number }) =>
  val.accessTokenMaxTTL && val.accessTokenTTL ? val.accessTokenTTL <= val.accessTokenMaxTTL : true;
