package models

import (
	"encoding/base64"
	"encoding/hex"
	"testing"
)

func display(t *testing.T, oid string, der []byte) *string {
	t.Helper()
	return CustomExtension{OID: oid, Value: base64.StdEncoding.EncodeToString(der)}.DisplayValue()
}

func TestDisplayValue_PresetsRoundTrip(t *testing.T) {
	cases := [][2]string{
		{oidNTDSSID, "S-1-5-21-1004336348-1177238915-682003330-1103"},
		{oidTemplateName, "Machine"},
		{oidApplicationPolicies, "1.3.6.1.5.5.7.3.2,1.3.6.1.5.5.7.3.1"},
		{oidApplicationPolicies, "1.3.6.1.4.1.311.20.2.2"},
		{oidApplicationPolicies, "1.2.4294967295"},
		{oidTemplateInformation, "1.3.6.1.4.1.311.21.8.1.2:100.3"},
		{oidTemplateInformation, "1.3.6.1.4.1.311.21.8.1.2:100"},
		{oidTLSFeature, "5"},
		{oidTLSFeature, "5,17"},
	}
	for _, c := range cases {
		der, ok := extensionPresets[c[0]].encode(c[1])
		if !ok {
			t.Fatalf("encode %s %q failed", c[0], c[1])
		}
		if got := display(t, c[0], der); got == nil || *got != c[1] {
			t.Fatalf("%s: got %v, want %q", c[0], got, c[1])
		}
	}
}

func TestDisplayValue_KnownEncodings(t *testing.T) {
	mustStaple, _ := hex.DecodeString("3003020105")
	if got := display(t, oidTLSFeature, mustStaple); got == nil || *got != "5" {
		t.Fatalf("must-staple = %v", got)
	}
	machine, _ := hex.DecodeString("1e0e004d0061006300680069006e0065")
	if got := display(t, oidTemplateName, machine); got == nil || *got != "Machine" {
		t.Fatalf("template name = %v", got)
	}
	utf8Text, _ := hex.DecodeString("0c086f70732d70726f64")
	if got := display(t, "1.2.3.4", utf8Text); got == nil || *got != "ops-prod" {
		t.Fatalf("free-form = %v", got)
	}
}

func TestDisplayValue_RefusesWhatDoesNotRoundTrip(t *testing.T) {
	notDER := []byte("not der at all")
	wrongShape, _ := hex.DecodeString("30030201ff")
	// An application policy with a CPS qualifier reads as a list of OIDs but would not encode back the same.
	withQualifier, _ := hex.DecodeString("303a3038060828060105050703013030302e06082b06010505070201162268747470733a2f2f6578616d706c652e636f6d2f637073")
	cases := []struct {
		oid string
		der []byte
	}{
		{oidNTDSSID, notDER},
		{oidNTDSSID, wrongShape},
		{oidApplicationPolicies, withQualifier},
		{oidTLSFeature, []byte{0x30, 0x00}},
		{"1.2.3.4", []byte{0x13, 0x02, 'h', 'i'}},
	}
	for _, c := range cases {
		if got := display(t, c.oid, c.der); got != nil {
			t.Fatalf("%s %x: got %q, want none", c.oid, c.der, *got)
		}
	}
}
