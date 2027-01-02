package models

// TODO(port): certificates-core. These enumerations belong to certificate-common; import them from there once ported.

type SubjectAttributeType string

const (
	SubjectCommonName         SubjectAttributeType = "common_name"
	SubjectOrganization       SubjectAttributeType = "organization"
	SubjectCountry            SubjectAttributeType = "country"
	SubjectState              SubjectAttributeType = "state"
	SubjectLocality           SubjectAttributeType = "locality"
	SubjectOrganizationalUnit SubjectAttributeType = "organizational_unit"
	SubjectDomainComponent    SubjectAttributeType = "domain_component"
)

var SubjectAttributeTypes = []SubjectAttributeType{
	SubjectCommonName, SubjectOrganization, SubjectCountry, SubjectState, SubjectLocality,
	SubjectOrganizationalUnit, SubjectDomainComponent,
}

type SANType string

const (
	SANDNSName   SANType = "dns_name"
	SANIPAddress SANType = "ip_address"
	SANEmail     SANType = "email"
	SANURI       SANType = "uri"
	SANUPN       SANType = "upn"
)

var SANTypes = []SANType{SANDNSName, SANIPAddress, SANEmail, SANURI, SANUPN}

var KeyUsages = []string{
	"digital_signature", "key_encipherment", "non_repudiation", "data_encipherment", "key_agreement",
	"key_cert_sign", "crl_sign", "encipher_only", "decipher_only",
}

var ExtendedKeyUsages = []string{
	"client_auth", "server_auth", "code_signing", "email_protection", "ocsp_signing", "smart_card_logon",
	"kdc_auth", "time_stamping", "any_purpose",
}

// keyUsagesOnlyForEncryption are the key usages a post-quantum or composite key cannot carry, because it can only sign.
var keyUsagesOnlyForEncryption = map[string]bool{
	"key_encipherment": true, "data_encipherment": true, "key_agreement": true, "encipher_only": true, "decipher_only": true,
}

// CommonNameReference is the SAN rule value standing for the request's common name.
const CommonNameReference = "{{request.commonName}}"

const (
	MaxRuleValues            = 100
	MaxDomainComponentSeqs   = 25
	MaxDomainComponents      = 50
	MaxTextColumnLength      = 255
	MaxCustomExtensionRules  = 20
	MaxCustomExtensionValue  = 2048
	MaxExtensionOIDLength    = 64
	MaxApplicationPolicies   = 20
	maxApplicationPolicyPart = 4294967295
)
