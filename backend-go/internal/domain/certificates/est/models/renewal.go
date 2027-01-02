package models

import (
	"crypto/x509"
	"math/big"
	"net"
	"net/url"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

const storedSerialHexLength = 40

// SerialHex is the serial as @peculiar/x509 prints it: lowercase hex of the DER integer bytes, keeping the sign
// byte a high first bit needs.
func SerialHex(serial *big.Int) string {
	hex := serial.Text(16)
	if len(hex)%2 == 1 {
		hex = "0" + hex
	}
	if hex[0] >= '8' {
		hex = "00" + hex
	}
	return hex
}

// SerialSpellings lists every way a stored certificate may spell the serial: as printed, minimal, byte
// aligned, with a sign byte, and zero-padded to 20 bytes.
func SerialSpellings(serial *big.Int) []string {
	given := SerialHex(serial)
	minimal := strings.TrimLeft(given, "0")
	if minimal == "" {
		minimal = "0"
	}
	aligned := minimal
	if len(aligned)%2 == 1 {
		aligned = "0" + aligned
	}
	spellings := []string{given, minimal, aligned}
	if strings.ContainsAny(aligned[:1], "89abcdef") {
		spellings = append(spellings, "00"+aligned)
	}
	if len(minimal) < storedSerialHexLength {
		spellings = append(spellings, strings.Repeat("0", storedSerialHexLength-len(minimal))+minimal)
	} else {
		spellings = append(spellings, minimal)
	}
	seen := map[string]bool{}
	unique := spellings[:0]
	for _, s := range spellings {
		if !seen[s] {
			seen[s] = true
			unique = append(unique, s)
		}
	}
	return unique
}

// CheckRenewalMatches refuses a reenrollment CSR whose subject or subject alternative names differ from the
// certificate being renewed. A CSR without SANs also matches a certificate whose only SAN copies its common
// name, which issuance adds by default.
func CheckRenewalMatches(csr *x509.CertificateRequest, cert *x509.Certificate) error {
	if csr.Subject.String() != cert.Subject.String() {
		return errutil.BadRequest("Subject mismatch")
	}
	certSANs := sanSet(cert.DNSNames, cert.EmailAddresses, cert.IPAddresses, cert.URIs)
	csrSANs := sanSet(csr.DNSNames, csr.EmailAddresses, csr.IPAddresses, csr.URIs)
	if sameSet(csrSANs, certSANs) {
		return nil
	}
	if len(csrSANs) == 0 && csr.Subject.CommonName != "" && len(certSANs) == 1 {
		for entry := range certSANs {
			if entry[strings.Index(entry, "-")+1:] == csr.Subject.CommonName {
				return nil
			}
		}
	}
	return errutil.BadRequest("Subject alternative names mismatch")
}

func sanSet(dns, emails []string, ips []net.IP, uris []*url.URL) map[string]bool {
	set := map[string]bool{}
	for _, d := range dns {
		set["dns-"+d] = true
	}
	for _, e := range emails {
		set["email-"+e] = true
	}
	for _, ip := range ips {
		set["ip-"+ip.String()] = true
	}
	for _, u := range uris {
		set["url-"+u.String()] = true
	}
	return set
}

func sameSet(a, b map[string]bool) bool {
	if len(a) != len(b) {
		return false
	}
	for k := range a {
		if !b[k] {
			return false
		}
	}
	return true
}
