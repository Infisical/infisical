package validate

import "regexp"

const HostnameMaxLength = 253

var hostnamePattern = regexp.MustCompile(
	`^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$`)

// IsValidHostname accepts dot-separated labels of letters, digits and inner hyphens, without a port.
func IsValidHostname(value string) bool {
	return len(value) <= HostnameMaxLength && hostnamePattern.MatchString(value)
}

var uuidPattern = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// IsUUID accepts the canonical 8-4-4-4-12 form of any version, which is what Zod's .uuid() does
// (the TypeScript helper is named isUuidV4 but never checked the version).
func IsUUID(value string) bool {
	return uuidPattern.MatchString(value)
}
