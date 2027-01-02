package models

import (
	"bytes"
	"encoding/asn1"
	"encoding/base64"
	"math"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf16"
)

// Extensions Infisical knows how to read as text. A value is shown only when writing that text back produces the
// same DER, so a value in any other shape has no display value.
const (
	oidTLSFeature          = "1.3.6.1.5.5.7.1.24"
	oidNTDSSID             = "1.3.6.1.4.1.311.25.2"
	oidTemplateName        = "1.3.6.1.4.1.311.20.2"
	oidTemplateInformation = "1.3.6.1.4.1.311.21.7"
	oidApplicationPolicies = "1.3.6.1.4.1.311.21.10"
)

const oidPatternSource = `[0-2](\.(0|[1-9][0-9]{0,14})){1,20}`

var (
	sidPattern                 = regexp.MustCompile(`^S-1-[0-9]{1,10}(-[0-9]{1,10}){1,14}$`)
	templateInformationPattern = regexp.MustCompile(`^(` + oidPatternSource + `):(0|[1-9][0-9]{0,4})(\.(0|[1-9][0-9]{0,4}))?$`)
)

type extensionPreset struct {
	describe func(der []byte) (string, bool)
	encode   func(text string) ([]byte, bool)
}

var extensionPresets = map[string]extensionPreset{
	oidTLSFeature:          {describeTLSFeature, encodeTLSFeature},
	oidNTDSSID:             {describeNTDSSID, encodeNTDSSID},
	oidTemplateName:        {describeBMPString, encodeBMPString},
	oidTemplateInformation: {describeTemplateInformation, encodeTemplateInformation},
	oidApplicationPolicies: {describeApplicationPolicies, encodeApplicationPolicies},
}

// DisplayValue is the extension's value as text: the preset reading of a known extension, else the text of a
// free-form extension stored as one UTF8String.
func (e CustomExtension) DisplayValue() *string {
	der, err := base64.StdEncoding.DecodeString(e.Value)
	if err != nil {
		return nil
	}
	preset, known := extensionPresets[e.OID]
	if !known {
		raw, ok := singleValue(der)
		if !ok || raw.Class != asn1.ClassUniversal || raw.Tag != asn1.TagUTF8String {
			return nil
		}
		text := string(raw.Bytes)
		return &text
	}
	text, ok := preset.describe(der)
	if !ok {
		return nil
	}
	if encoded, ok := preset.encode(text); !ok || !bytes.Equal(encoded, der) {
		return nil
	}
	return &text
}

func singleValue(der []byte) (asn1.RawValue, bool) {
	var raw asn1.RawValue
	rest, err := asn1.Unmarshal(der, &raw)
	return raw, err == nil && len(rest) == 0
}

func describeTLSFeature(der []byte) (string, bool) {
	var features []int64
	if rest, err := asn1.Unmarshal(der, &features); err != nil || len(rest) > 0 || len(features) == 0 {
		return "", false
	}
	parts := make([]string, len(features))
	for i, f := range features {
		parts[i] = strconv.FormatInt(f, 10)
	}
	return strings.Join(parts, ","), true
}

func encodeTLSFeature(text string) ([]byte, bool) {
	var features []int64
	for _, part := range strings.Split(text, ",") {
		n, err := strconv.ParseInt(strings.TrimSpace(part), 10, 64)
		if err != nil {
			return nil, false
		}
		features = append(features, n)
	}
	der, err := asn1.Marshal(features)
	return der, err == nil
}

// The NTDS security identifier is a GeneralName otherName: [0] { OID 1.3.6.1.4.1.311.25.2.1, [0] { OCTET STRING sid } }.
func describeNTDSSID(der []byte) (string, bool) {
	var outer asn1.RawValue
	if rest, err := asn1.Unmarshal(der, &outer); err != nil || len(rest) > 0 || outer.Tag != asn1.TagSequence {
		return "", false
	}
	var otherName asn1.RawValue
	if _, err := asn1.Unmarshal(outer.Bytes, &otherName); err != nil || otherName.Class != asn1.ClassContextSpecific || otherName.Tag != 0 {
		return "", false
	}
	var typeID asn1.RawValue
	rest, err := asn1.Unmarshal(otherName.Bytes, &typeID)
	if oid, ok := decodeOID(typeID); err != nil || !ok || oid != oidNTDSSID+".1" {
		return "", false
	}
	var tagged asn1.RawValue
	if _, err := asn1.Unmarshal(rest, &tagged); err != nil || tagged.Class != asn1.ClassContextSpecific || tagged.Tag != 0 {
		return "", false
	}
	var sid []byte
	if _, err := asn1.Unmarshal(tagged.Bytes, &sid); err != nil || !sidPattern.Match(sid) {
		return "", false
	}
	return string(sid), true
}

func encodeNTDSSID(sid string) ([]byte, bool) {
	oidDER, ok := encodeOID(oidNTDSSID + ".1")
	if !ok {
		return nil, false
	}
	sidDER, _ := asn1.Marshal([]byte(sid))
	value, _ := asn1.Marshal(asn1.RawValue{Class: asn1.ClassContextSpecific, Tag: 0, IsCompound: true, Bytes: sidDER})
	otherName, _ := asn1.Marshal(asn1.RawValue{Class: asn1.ClassContextSpecific, Tag: 0, IsCompound: true, Bytes: append(oidDER, value...)})
	der, err := asn1.Marshal(asn1.RawValue{Class: asn1.ClassUniversal, Tag: asn1.TagSequence, IsCompound: true, Bytes: otherName})
	return der, err == nil
}

func describeBMPString(der []byte) (string, bool) {
	raw, ok := singleValue(der)
	if !ok || raw.Class != asn1.ClassUniversal || raw.Tag != asn1.TagBMPString || len(raw.Bytes)%2 != 0 {
		return "", false
	}
	units := make([]uint16, len(raw.Bytes)/2)
	for i := range units {
		units[i] = uint16(raw.Bytes[2*i])<<8 | uint16(raw.Bytes[2*i+1])
	}
	return string(utf16.Decode(units)), true
}

func encodeBMPString(text string) ([]byte, bool) {
	var b []byte
	for _, u := range utf16.Encode([]rune(text)) {
		b = append(b, byte(u>>8), byte(u))
	}
	der, err := asn1.Marshal(asn1.RawValue{Class: asn1.ClassUniversal, Tag: asn1.TagBMPString, Bytes: b})
	return der, err == nil
}

func describeTemplateInformation(der []byte) (string, bool) {
	var seq asn1.RawValue
	if rest, err := asn1.Unmarshal(der, &seq); err != nil || len(rest) > 0 || seq.Tag != asn1.TagSequence {
		return "", false
	}
	var template asn1.RawValue
	rest, err := asn1.Unmarshal(seq.Bytes, &template)
	oid, ok := decodeOID(template)
	if err != nil || !ok {
		return "", false
	}
	var major int64
	if rest, err = asn1.Unmarshal(rest, &major); err != nil {
		return "", false
	}
	text := oid + ":" + strconv.FormatInt(major, 10)
	if len(rest) > 0 {
		var minor int64
		if _, err := asn1.Unmarshal(rest, &minor); err != nil {
			return "", false
		}
		text += "." + strconv.FormatInt(minor, 10)
	}
	return text, true
}

func encodeTemplateInformation(text string) ([]byte, bool) {
	m := templateInformationPattern.FindStringSubmatch(text)
	if m == nil {
		return nil, false
	}
	body, ok := encodeOID(m[1])
	if !ok {
		return nil, false
	}
	numbers := []string{m[4]}
	if m[6] != "" {
		numbers = append(numbers, m[6])
	}
	for _, n := range numbers {
		v, _ := strconv.ParseInt(n, 10, 64)
		der, err := asn1.Marshal(v)
		if err != nil {
			return nil, false
		}
		body = append(body, der...)
	}
	der, err := asn1.Marshal(asn1.RawValue{Class: asn1.ClassUniversal, Tag: asn1.TagSequence, IsCompound: true, Bytes: body})
	return der, err == nil
}

// Application Policies use the Certificate Policies syntax, with one OID and no qualifiers per entry.
func describeApplicationPolicies(der []byte) (string, bool) {
	var policies []asn1.RawValue
	if rest, err := asn1.Unmarshal(der, &policies); err != nil || len(rest) > 0 || len(policies) == 0 {
		return "", false
	}
	oids := make([]string, len(policies))
	for i, p := range policies {
		var id asn1.RawValue
		rest, err := asn1.Unmarshal(p.Bytes, &id)
		oid, ok := decodeOID(id)
		if err != nil || len(rest) > 0 || !ok {
			return "", false
		}
		oids[i] = oid
	}
	return strings.Join(oids, ","), true
}

func encodeApplicationPolicies(text string) ([]byte, bool) {
	var body []byte
	for _, s := range strings.Split(text, ",") {
		id, ok := encodeOID(s)
		if !ok {
			return nil, false
		}
		policy, err := asn1.Marshal(asn1.RawValue{Class: asn1.ClassUniversal, Tag: asn1.TagSequence, IsCompound: true, Bytes: id})
		if err != nil {
			return nil, false
		}
		body = append(body, policy...)
	}
	der, err := asn1.Marshal(asn1.RawValue{Class: asn1.ClassUniversal, Tag: asn1.TagSequence, IsCompound: true, Bytes: body})
	return der, err == nil
}

// decodeOID reads an OBJECT IDENTIFIER whose arcs may exceed 32 bits, which encoding/asn1 refuses.
func decodeOID(raw asn1.RawValue) (string, bool) {
	if raw.Class != asn1.ClassUniversal || raw.Tag != asn1.TagOID || len(raw.Bytes) == 0 {
		return "", false
	}
	var arcs []uint64
	var v uint64
	for i, b := range raw.Bytes {
		if v == 0 && b == 0x80 || v > math.MaxUint64>>7 {
			return "", false
		}
		v = v<<7 | uint64(b&0x7f)
		if b&0x80 != 0 {
			if i == len(raw.Bytes)-1 {
				return "", false
			}
			continue
		}
		arcs = append(arcs, v)
		v = 0
	}
	first := uint64(2)
	if arcs[0] < 80 {
		first = arcs[0] / 40
	}
	parts := []string{strconv.FormatUint(first, 10), strconv.FormatUint(arcs[0]-40*first, 10)}
	for _, a := range arcs[1:] {
		parts = append(parts, strconv.FormatUint(a, 10))
	}
	return strings.Join(parts, "."), true
}

// encodeOID writes an OBJECT IDENTIFIER in DER from its dotted form.
func encodeOID(s string) ([]byte, bool) {
	parts := strings.Split(s, ".")
	if len(parts) < 2 {
		return nil, false
	}
	arcs := make([]uint64, len(parts))
	for i, p := range parts {
		n, err := strconv.ParseUint(p, 10, 64)
		if err != nil {
			return nil, false
		}
		arcs[i] = n
	}
	if arcs[0] > 2 || arcs[0] < 2 && arcs[1] >= 40 {
		return nil, false
	}
	var body []byte
	for _, a := range append([]uint64{arcs[0]*40 + arcs[1]}, arcs[2:]...) {
		chunk := []byte{byte(a & 0x7f)}
		for a >>= 7; a > 0; a >>= 7 {
			chunk = append([]byte{byte(a&0x7f) | 0x80}, chunk...)
		}
		body = append(body, chunk...)
	}
	der, err := asn1.Marshal(asn1.RawValue{Class: asn1.ClassUniversal, Tag: asn1.TagOID, Bytes: body})
	return der, err == nil
}
