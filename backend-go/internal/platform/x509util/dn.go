package x509util

import (
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/hex"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

var (
	oidCountry            = asn1.ObjectIdentifier{2, 5, 4, 6}
	oidOrganization       = asn1.ObjectIdentifier{2, 5, 4, 10}
	oidOrganizationalUnit = asn1.ObjectIdentifier{2, 5, 4, 11}
	oidProvince           = asn1.ObjectIdentifier{2, 5, 4, 8}
	oidCommonName         = asn1.ObjectIdentifier{2, 5, 4, 3}
	oidLocality           = asn1.ObjectIdentifier{2, 5, 4, 7}
	oidDomainComponent    = asn1.ObjectIdentifier{0, 9, 2342, 19200300, 100, 1, 25}
	oidEmailAddress       = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 9, 1}
)

var nameByOID = map[string]string{
	"2.5.4.3": "CN", "2.5.4.7": "L", "2.5.4.8": "ST", "2.5.4.10": "O", "2.5.4.11": "OU", "2.5.4.6": "C",
	"0.9.2342.19200300.100.1.25": "DC", "1.2.840.113549.1.9.1": "E", "2.5.4.42": "G", "2.5.4.43": "I",
	"2.5.4.4": "SN", "2.5.4.12": "T",
}

var oidByName = func() map[string]asn1.ObjectIdentifier {
	m := map[string]asn1.ObjectIdentifier{}
	for oid, name := range nameByOID {
		parsed, err := parseOID(oid)
		if err != nil {
			panic(fmt.Sprintf("x509util: bad OID constant %q", oid))
		}
		m[name] = parsed
	}
	return m
}()

// DNParts are the subject attributes a CA or certificate is configured with.
type DNParts struct {
	CommonName       string
	Organization     string
	OU               string
	Country          string
	Province         string
	Locality         string
	DomainComponents []string
}

// Name is an ordered subject, one attribute per RDN, as @peculiar/x509 builds it from JSON.
type Name struct {
	rdns pkix.RDNSequence
}

var ErrNonASCIIDomainComponent = errors.New("x509util: domain component is not ASCII")

// BuildName orders the attributes DC (reversed), C, O, OU, ST, CN, L and skips empty ones
// (createDistinguishedName in TS).
func BuildName(p DNParts) (*Name, error) {
	n := &Name{}
	for i := len(p.DomainComponents) - 1; i >= 0; i-- {
		dc := p.DomainComponents[i]
		if dc == "" {
			continue
		}
		if !isASCII(dc) {
			return nil, fmt.Errorf("%w: %q", ErrNonASCIIDomainComponent, dc)
		}
		n.add(oidDomainComponent, dc)
	}
	for _, a := range []struct {
		oid   asn1.ObjectIdentifier
		value string
	}{
		{oidCountry, p.Country}, {oidOrganization, p.Organization}, {oidOrganizationalUnit, p.OU},
		{oidProvince, p.Province}, {oidCommonName, p.CommonName}, {oidLocality, p.Locality},
	} {
		if a.value != "" {
			n.add(a.oid, a.value)
		}
	}
	return n, nil
}

func (n *Name) add(oid asn1.ObjectIdentifier, value string) {
	n.rdns = append(n.rdns, []pkix.AttributeTypeAndValue{{Type: oid, Value: typedValue(oid, value)}})
}

// typedValue picks the string type @peculiar/x509 picks: IA5String for DC and emailAddress,
// PrintableString when the value allows it, otherwise UTF8String.
func typedValue(oid asn1.ObjectIdentifier, value string) asn1.RawValue {
	tag := asn1.TagUTF8String
	switch {
	case oid.Equal(oidDomainComponent) || oid.Equal(oidEmailAddress):
		tag = asn1.TagIA5String
	case isPrintableString(value):
		tag = asn1.TagPrintableString
	}
	return asn1.RawValue{Class: asn1.ClassUniversal, Tag: tag, Bytes: []byte(value)}
}

var printableString = regexp.MustCompile(`^[A-Za-z0-9 '()+,\-./:=?]*$`)

func isPrintableString(s string) bool { return printableString.MatchString(s) }

func isASCII(s string) bool {
	for _, r := range s {
		if r > 0x7f {
			return false
		}
	}
	return true
}

// DER is the encoded RDNSequence, for x509.Certificate.RawSubject and RawIssuer.
func (n *Name) DER() ([]byte, error) { return asn1.Marshal(n.rdns) }

// String prints the name as @peculiar/x509 Name.toString does: "type=value" per attribute in
// encoded order, joined with ", " (and "+" inside a multi-valued RDN).
func (n *Name) String() string {
	parts := make([]string, 0, len(n.rdns))
	for _, rdn := range n.rdns {
		attrs := make([]string, 0, len(rdn))
		for _, atv := range rdn {
			attrs = append(attrs, attributeName(atv.Type)+"="+escapeValue(attributeString(atv.Value)))
		}
		parts = append(parts, strings.Join(attrs, "+"))
	}
	return strings.Join(parts, ", ")
}

// Parts reads the configured attributes; a repeated attribute keeps its last value.
func (n *Name) Parts() DNParts {
	var p DNParts
	var dcs []string
	for _, rdn := range n.rdns {
		for _, atv := range rdn {
			v := attributeString(atv.Value)
			switch {
			case atv.Type.Equal(oidCountry):
				p.Country = v
			case atv.Type.Equal(oidOrganization):
				p.Organization = v
			case atv.Type.Equal(oidOrganizationalUnit):
				p.OU = v
			case atv.Type.Equal(oidProvince):
				p.Province = v
			case atv.Type.Equal(oidCommonName):
				p.CommonName = v
			case atv.Type.Equal(oidLocality):
				p.Locality = v
			case atv.Type.Equal(oidDomainComponent):
				dcs = append(dcs, v)
			}
		}
	}
	for i := len(dcs) - 1; i >= 0; i-- {
		p.DomainComponents = append(p.DomainComponents, dcs[i])
	}
	return p
}

// NameFromDER parses an encoded RDNSequence (a certificate's RawSubject).
func NameFromDER(der []byte) (*Name, error) {
	var seq pkix.RDNSequence
	rest, err := asn1.Unmarshal(der, &seq)
	if err != nil {
		return nil, err
	}
	if len(rest) > 0 {
		return nil, errors.New("x509util: trailing data after name")
	}
	return &Name{rdns: seq}, nil
}

// ParseName parses the printed form (String) back into a name, as @peculiar/x509 Name(string) does.
func ParseName(dn string) (*Name, error) {
	n := &Name{}
	var current []pkix.AttributeTypeAndValue
	i := 0
	for i < len(dn) {
		for i < len(dn) && dn[i] == ' ' {
			i++
		}
		eq := strings.IndexByte(dn[i:], '=')
		if eq == -1 {
			return nil, fmt.Errorf("x509util: invalid distinguished name %q", dn)
		}
		typ := strings.TrimSpace(dn[i : i+eq])
		i += eq + 1
		value, next, sep := readValue(dn, i)
		i = next
		oid, err := attributeOID(typ)
		if err != nil {
			return nil, err
		}
		current = append(current, pkix.AttributeTypeAndValue{Type: oid, Value: typedValue(oid, value)})
		if sep != '+' {
			n.rdns = append(n.rdns, current)
			current = nil
		}
	}
	if current != nil {
		n.rdns = append(n.rdns, current)
	}
	return n, nil
}

func readValue(dn string, i int) (value string, next int, sep byte) {
	var b strings.Builder
	if i < len(dn) && dn[i] == '"' {
		i++
		for i < len(dn) && dn[i] != '"' {
			if dn[i] == '\\' && i+1 < len(dn) {
				i++
			}
			b.WriteByte(dn[i])
			i++
		}
		i++
		for i < len(dn) && dn[i] != ',' && dn[i] != '+' {
			i++
		}
	} else {
		for i < len(dn) && dn[i] != ',' && dn[i] != '+' {
			if dn[i] == '\\' && i+1 < len(dn) {
				if i+2 < len(dn) && isHex(dn[i+1]) && isHex(dn[i+2]) {
					decoded, err := hex.DecodeString(dn[i+1 : i+3])
					if err == nil {
						b.Write(decoded)
					}
					i += 3
					continue
				}
				i++
			}
			b.WriteByte(dn[i])
			i++
		}
	}
	if i < len(dn) {
		sep = dn[i]
		i++
	}
	return b.String(), i, sep
}

func isHex(c byte) bool {
	return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
}

func attributeOID(name string) (asn1.ObjectIdentifier, error) {
	if oid, ok := oidByName[strings.ToUpper(name)]; ok {
		return oid, nil
	}
	return parseOID(name)
}

func parseOID(s string) (asn1.ObjectIdentifier, error) {
	var oid asn1.ObjectIdentifier
	for _, part := range strings.Split(s, ".") {
		var v int
		if _, err := fmt.Sscanf(part, "%d", &v); err != nil {
			return nil, fmt.Errorf("x509util: unknown attribute type %q", s)
		}
		oid = append(oid, v)
	}
	if len(oid) < 2 {
		return nil, fmt.Errorf("x509util: unknown attribute type %q", s)
	}
	return oid, nil
}

func attributeName(oid asn1.ObjectIdentifier) string {
	if name, ok := nameByOID[oid.String()]; ok {
		return name
	}
	return oid.String()
}

func attributeString(v any) string {
	switch t := v.(type) {
	case string:
		return t
	case asn1.RawValue:
		return string(t.Bytes)
	}
	return fmt.Sprint(v)
}

var (
	escapeSpecial  = regexp.MustCompile(`([,+"\\<>;])`)
	escapeLeading  = regexp.MustCompile(`^([ #])`)
	escapeTrailing = regexp.MustCompile(`( )$`)
	escapeControl  = regexp.MustCompile(`[\r\n\t]`)
)

// escapeValue mirrors @peculiar/x509's escape, including that it hex-escapes only the first
// control character.
func escapeValue(v string) string {
	v = escapeSpecial.ReplaceAllString(v, `\$1`)
	v = escapeLeading.ReplaceAllString(v, `\$1`)
	v = escapeTrailing.ReplaceAllString(v, `\$1`)
	if loc := escapeControl.FindStringIndex(v); loc != nil {
		v = v[:loc[0]] + `\` + strings.ToUpper(hex.EncodeToString([]byte(v[loc[0]:loc[1]]))) + v[loc[1]:]
	}
	return v
}
