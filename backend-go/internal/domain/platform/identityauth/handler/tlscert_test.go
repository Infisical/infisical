package handler

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestClientCertificateHeadersRead(t *testing.T) {
	headers := ClientCertificateHeaders{Leaf: "Client-Cert", Chain: "Client-Cert-Chain"}
	request := func(leaf, chain string) *http.Request {
		r := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/", http.NoBody)
		if leaf != "" {
			r.Header.Set("Client-Cert", leaf)
		}
		if chain != "" {
			r.Header.Set("Client-Cert-Chain", chain)
		}
		return r
	}
	long := strings.Repeat("A", 70)

	if got := headers.read(request("", "")); got != "" {
		t.Fatalf("no header: %q", got)
	}
	if got := headers.read(request("-----BEGIN%20CERTIFICATE-----", ":AAAA:")); got != "-----BEGIN%20CERTIFICATE-----" {
		t.Fatalf("a percent-encoded PEM chain is passed on: %q", got)
	}
	want := "-----BEGIN CERTIFICATE-----\n" + long[:64] + "\n" + long[64:] + "\n-----END CERTIFICATE-----\n" +
		"-----BEGIN CERTIFICATE-----\nBBBB\n-----END CERTIFICATE-----\n-----BEGIN CERTIFICATE-----\nCCCC\n-----END CERTIFICATE-----"
	if got := headers.read(request(":"+long+":", ":BBBB:, :CCCC:")); got != want {
		t.Fatalf("RFC 9440 leaf and chain:\n%s", got)
	}
	if got := headers.read(request(":AAAA:", ":not base64!:")); got != ":AAAA:" {
		t.Fatalf("a malformed chain item leaves the leaf as sent: %q", got)
	}
	if got := (ClientCertificateHeaders{}).read(request(":AAAA:", "")); got != "" {
		t.Fatalf("no configured header: %q", got)
	}
}

func TestTLSCertNamesParse(t *testing.T) {
	parse := func(body string) (allowedNames, error) {
		var names tlsCertNames
		if err := json.Unmarshal([]byte(body), &names); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		return names.parse()
	}
	names, err := parse(`{"allowedCommonNames":" web , api ","allowedSubjectAltNames":[" DNS:web.example.com "]}`)
	if err != nil || *names.CommonNames != "web,api" || names.SubjectAltNames[0] != "DNS:web.example.com" {
		t.Fatalf("names = %+v, %v", names, err)
	}
	names, err = parse(`{"allowedCommonNames":null,"allowedSubjectAltNames":null}`)
	if err != nil || !names.CommonNamesSent || names.CommonNames != nil || !names.SANsSent || names.SubjectAltNames != nil {
		t.Fatalf("null clears: %+v, %v", names, err)
	}
	if names, err = parse(`{}`); err != nil || names.CommonNamesSent || names.SANsSent {
		t.Fatalf("left out keeps: %+v, %v", names, err)
	}
	_, err = parse(`{"allowedSubjectAltNames":["spiffe://a/b","2001:db8::1"]}`)
	want := `Invalid subject alternative name entries: spiffe://a/b, 2001:db8::1. Prefix non-DNS values with their type (e.g. "URI:spiffe://...", "IP:10.0.0.1", "EMAIL:svc@example.com").`
	if err == nil || !strings.Contains(err.Error(), want) {
		t.Fatalf("invalid entries: %v", err)
	}
	if _, err = parse(`{"allowedSubjectAltNames":["` + strings.Repeat("a", 4100) + `"]}`); err == nil {
		t.Fatal("an allow list over 4096 characters was accepted")
	}
}
