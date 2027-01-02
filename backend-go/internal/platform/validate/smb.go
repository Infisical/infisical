package validate

import "strings"

// Rules for SMB connections and Windows local accounts.
var (
	IsValidWindowsUsername = Characters(AlphaNumeric, Hyphen, Underscore, Period)
	// IsValidSMBHost accepts hostnames and IPv4 addresses.
	IsValidSMBHost   = Characters(AlphaNumeric, Period, Hyphen)
	IsValidSMBDomain = Characters(AlphaNumeric, Period, Hyphen, Underscore)
)

// DangerousSMBChars could enable command or RPC injection in a Windows/SMB context: command
// separators, argument separators and string delimiters.
var DangerousSMBChars = []string{";", " ", "'", `"`, "`", "|"}

const (
	SMBMaxWindowsUsernameLength = 20
	SMBMaxAdminUsernameLength   = 104
	SMBMaxHostLength            = 253
	SMBMaxDomainLength          = 255
)

func ContainsDangerousSMBChars(value string) bool {
	for _, char := range DangerousSMBChars {
		if strings.Contains(value, char) {
			return true
		}
	}
	return false
}

func IsValidSMBPassword(password string) bool {
	return !ContainsDangerousSMBChars(password)
}
