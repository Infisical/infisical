package models

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

// TODO(port): certificates-core. Custom extension presets belong to certificate-common; import them from there once ported.

const (
	OIDTLSFeature                 = "1.3.6.1.5.5.7.1.24"
	OIDNTDSSID                    = "1.3.6.1.4.1.311.25.2"
	OIDMSCertificateTemplateName  = "1.3.6.1.4.1.311.20.2"
	OIDMSCertificateTemplateInfo  = "1.3.6.1.4.1.311.21.7"
	OIDMSApplicationPolicies      = "1.3.6.1.4.1.311.21.10"
	reservedExtensionOIDPrefix    = "2.5.29."
	extensionOIDPatternSource     = `[0-2](\.(0|[1-9][0-9]{0,14})){1,20}`
	maxSIDSubAuthority            = 0xffffffff
	maxTemplateNameLength         = 64
	maxApplicationPolicyOIDNumber = 4294967295
)

var (
	ExtensionOIDPattern          = regexp.MustCompile(`^` + extensionOIDPatternSource + `$`)
	tlsFeaturePattern            = regexp.MustCompile(`^[0-9]{1,5}(,[0-9]{1,5})*$`)
	templateInformationPattern   = regexp.MustCompile(`^(` + extensionOIDPatternSource + `):(0|[1-9][0-9]{0,4})(\.(0|[1-9][0-9]{0,4}))?$`)
	applicationPoliciesPattern   = regexp.MustCompile(`^` + extensionOIDPatternSource + `(,` + extensionOIDPatternSource + `)*$`)
	sidPattern                   = regexp.MustCompile(`^S-1-[0-9]{1,10}(-[0-9]{1,10}){1,14}$`)
	reservedExtensionOIDMessages = map[string]string{
		"1.3.6.1.5.5.7.1.1":      "OID 1.3.6.1.5.5.7.1.1 is the authority information access extension, which Infisical manages, so it cannot be used as a custom extension.",
		"1.3.6.1.4.1.311.20.2.3": "Use a UPN subject alternative name instead of declaring OID 1.3.6.1.4.1.311.20.2.3 as a custom extension.",
	}
)

type extensionPreset struct {
	critical      bool
	validateInput func(string) string
}

var extensionPresets = map[string]extensionPreset{
	OIDTLSFeature: {validateInput: func(v string) string {
		if tlsFeaturePattern.MatchString(v) {
			return ""
		}
		return "Value must be a comma-separated list of TLS feature numbers, for example 5 for OCSP must-staple"
	}},
	OIDNTDSSID: {validateInput: func(v string) string {
		if isValidSID(v) {
			return ""
		}
		return "Value must be a security identifier as Active Directory shows it, with no leading zeros and each sub-authority at most 4294967295, for example S-1-5-21-1004336348-1177238915-682003330-1103"
	}},
	OIDMSCertificateTemplateName: {validateInput: validateTemplateName},
	OIDMSCertificateTemplateInfo: {validateInput: func(v string) string {
		if templateInformationPattern.MatchString(v) {
			return ""
		}
		return "Value must be the template OID, a colon, then the version, for example 1.3.6.1.4.1.311.21.8.1.2:100.3"
	}},
	OIDMSApplicationPolicies: {validateInput: validateApplicationPolicies},
}

// ValidateExtensionOID applies the rules the request schema checks on an OID, returning the error message or "".
func ValidateExtensionOID(oid string) string {
	if len(oid) > MaxExtensionOIDLength {
		return fmt.Sprintf("OID cannot exceed %d characters", MaxExtensionOIDLength)
	}
	if !ExtensionOIDPattern.MatchString(oid) {
		return "OID must be dot-separated integers, for example 1.3.6.1.4.1.311.25.2"
	}
	arcs := strings.Split(oid, ".")
	if second, _ := strconv.Atoi(arcs[1]); arcs[0] != "2" && second > 39 {
		return "When an OID starts with 0 or 1, its second arc must be 39 or lower"
	}
	return ""
}

func isValidSID(sid string) bool {
	if !sidPattern.MatchString(sid) {
		return false
	}
	parts := strings.Split(sid, "-")
	for _, part := range parts[1:] {
		if len(part) > 1 && strings.HasPrefix(part, "0") {
			return false
		}
	}
	for _, part := range parts[3:] {
		if n, _ := strconv.ParseUint(part, 10, 64); n > maxSIDSubAuthority {
			return false
		}
	}
	return true
}

func validateTemplateName(v string) string {
	if v == "" {
		return "Value must be a certificate template name"
	}
	utf16Length, outsideBMP := 0, false
	for _, r := range v {
		utf16Length++
		if r > 0xffff {
			utf16Length++
			outsideBMP = true
		}
	}
	if utf16Length > maxTemplateNameLength {
		return "Template name cannot exceed 64 characters"
	}
	if outsideBMP {
		return "Template name cannot contain characters outside the basic multilingual plane"
	}
	return ""
}

func validateApplicationPolicies(v string) string {
	if !applicationPoliciesPattern.MatchString(v) {
		return "Value must be a comma-separated list of object identifiers with no spaces, for example 1.3.6.1.5.5.7.3.1,1.3.6.1.5.5.7.3.2"
	}
	oids := strings.Split(v, ",")
	if len(oids) > MaxApplicationPolicies {
		return fmt.Sprintf("Application policies can list at most %d object identifiers", MaxApplicationPolicies)
	}
	for _, oid := range oids {
		if ValidateExtensionOID(oid) != "" {
			return fmt.Sprintf("Each object identifier must be at most %d characters, and its second number must be 39 or lower when it starts with 0 or 1", MaxExtensionOIDLength)
		}
	}
	for _, oid := range oids {
		for _, part := range strings.Split(oid, ".") {
			if n, _ := strconv.ParseUint(part, 10, 64); n > maxApplicationPolicyOIDNumber {
				return fmt.Sprintf("Each number in an object identifier must be %d or lower", maxApplicationPolicyOIDNumber)
			}
		}
	}
	if d := findDuplicates(oids); len(d) > 0 {
		return fmt.Sprintf("Object identifier %s is listed more than once", d[0])
	}
	return ""
}

func isReservedExtensionOID(oid string) bool {
	_, reserved := reservedExtensionOIDMessages[oid]
	return reserved || strings.HasPrefix(oid, reservedExtensionOIDPrefix)
}

func describeReservedExtensionOID(oid string) string {
	if message, ok := reservedExtensionOIDMessages[oid]; ok {
		return message
	}
	return fmt.Sprintf("OID %s is a standard X.509 extension that Infisical manages, so it cannot be used as a custom extension.", oid)
}

func validateExtensionValue(oid, value string) string {
	if preset, ok := extensionPresets[oid]; ok {
		return preset.validateInput(value)
	}
	if value == "" {
		return "Value cannot be empty"
	}
	if len(value) > MaxCustomExtensionValue {
		return fmt.Sprintf("Value cannot exceed %d bytes", MaxCustomExtensionValue)
	}
	return ""
}

func isWildcardPattern(value string) bool { return strings.Contains(value, "*") }

func validateCustomExtensionRules(rules []CustomExtensionRule) error {
	if len(rules) > MaxCustomExtensionRules {
		return errutil.BadRequest("A policy cannot have more than %d custom extension rules", MaxCustomExtensionRules)
	}
	seen := map[string]bool{}
	for _, rule := range rules {
		if seen[rule.OID] {
			return errutil.BadRequest("Duplicate custom extension rule for OID '%s'. Each OID must appear only once.", rule.OID)
		}
		seen[rule.OID] = true
		if isReservedExtensionOID(rule.OID) {
			return errutil.BadRequest("%s", describeReservedExtensionOID(rule.OID))
		}
		for _, pattern := range concat(rule.Allowed, rule.Required, rule.Denied) {
			if err := validateExtensionPattern(rule.OID, pattern); err != nil {
				return err
			}
		}
		var conflicting []string
		for _, p := range rule.Required {
			if contains(rule.Denied, p) {
				conflicting = append(conflicting, p)
			}
		}
		if len(conflicting) > 0 {
			return errutil.BadRequest("Custom extension rule for OID '%s' both requires and denies %s, so no value could ever satisfy it.", rule.OID, strings.Join(conflicting, ", "))
		}
		if preset, ok := extensionPresets[rule.OID]; ok && rule.Critical != nil {
			return errutil.BadRequest("Custom extension '%s' is always emitted as %s, so its criticality cannot be constrained.", rule.OID, criticalityWord(preset.critical))
		}
	}
	return nil
}

func validateExtensionPattern(oid, pattern string) error {
	if oid == OIDMSApplicationPolicies && strings.Contains(pattern, ",") {
		return errutil.BadRequest("Custom extension rule for OID '%s' lists '%s', but each entry in an Application policies rule is a single OID, because the rule checks each OID in the list on its own. Add one entry per OID.", oid, pattern)
	}
	if isWildcardPattern(pattern) {
		return nil
	}
	if oid == OIDMSApplicationPolicies && !ExtensionOIDPattern.MatchString(pattern) {
		return errutil.BadRequest("Custom extension rule for OID '%s' lists '%s', which is not an OID. Each entry in an Application policies rule is a single OID with no spaces, for example 1.3.6.1.5.5.7.3.1. Patterns may use * as a wildcard to cover a range of values.", oid, pattern)
	}
	if invalid := validateExtensionValue(oid, pattern); invalid != "" {
		return errutil.BadRequest("Custom extension rule for OID '%s' lists '%s', which this extension can never take, so the rule would never apply. %s. Patterns may use * as a wildcard to cover a range of values.", oid, pattern, invalid)
	}
	return nil
}

func criticalityWord(critical bool) string {
	if critical {
		return "critical"
	}
	return "non-critical"
}
