// Package x509util holds the X.509, CSR and distinguished-name helpers shared by the certificate
// authority and certificate capabilities. Subjects are built and printed the way the TS backend's
// @peculiar/x509 Name does, because the printed form is stored (internal_certificate_authorities.dn)
// and re-signed on renewal, so both backends must agree on it byte for byte.
package x509util
