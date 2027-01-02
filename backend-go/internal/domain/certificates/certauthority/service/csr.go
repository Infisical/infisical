package service

import (
	"context"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"fmt"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/x509util"
)

var (
	oidBasicConstraints     = asn1.ObjectIdentifier{2, 5, 29, 19}
	oidKeyUsage             = asn1.ObjectIdentifier{2, 5, 29, 15}
	oidSubjectKeyIdentifier = asn1.ObjectIdentifier{2, 5, 29, 14}
)

// intermediateCAKeyUsage is keyCertSign, cRLSign and digitalSignature as the DER bit string
// (bits 0, 5 and 6).
var intermediateCAKeyUsage = asn1.BitString{Bytes: []byte{0x86}, BitLength: 7}

// pathLengthForRequest applies the CA's stored path length over the requested one: a CA that already
// has a certificate keeps its constraint.
func pathLengthForRequest(stored *int, requested *int, allowNoLimitDefault bool) (int, error) {
	current := -1
	if stored != nil {
		current = *stored
	}
	if current >= 0 && requested != nil && *requested != current && !(allowNoLimitDefault && *requested == -1) {
		return 0, errutil.BadRequest("Path length %d doesn't match this CA's current certificate (%d). Use %d or leave it out.", *requested, current, current)
	}
	if current >= 0 {
		return current, nil
	}
	if requested != nil {
		return *requested, nil
	}
	return -1, nil
}

func caCSRExtensions(pathLength int, ski []byte) ([]pkix.Extension, error) {
	type basicConstraints struct {
		IsCA       bool `asn1:"optional"`
		MaxPathLen int  `asn1:"optional,default:-1"`
	}
	bc, err := asn1.Marshal(basicConstraints{IsCA: true, MaxPathLen: pathLength})
	if err != nil {
		return nil, err
	}
	ku, err := asn1.Marshal(intermediateCAKeyUsage)
	if err != nil {
		return nil, err
	}
	skiDER, err := asn1.Marshal(ski)
	if err != nil {
		return nil, err
	}
	return []pkix.Extension{
		{Id: oidBasicConstraints, Critical: true, Value: bc},
		{Id: oidKeyUsage, Critical: true, Value: ku},
		{Id: oidSubjectKeyIdentifier, Value: skiDER},
	}, nil
}

// CSR is a certificate signing request for an intermediate CA to hand to its parent.
type CSR struct {
	CA            *models.CA
	CSR           string
	MaxPathLength int
}

func (s *Service) CSR(ctx context.Context, actor *auth.Identity, id uuid.UUID, maxPathLength *int) (*CSR, error) {
	ca, err := s.loadInternal(ctx, actor, pgtx.Replica, id, ActionEdit)
	if err != nil {
		return nil, err
	}
	internal := ca.Internal()
	if x509util.KeyAlgorithm(internal.KeyAlgorithm).IsPQC() {
		return nil, errutil.NotImplemented("Post-quantum CA key algorithms are not available in this server yet")
	}
	signer, _, err := s.caSigner(ctx, pgtx.Replica, ca)
	if err != nil {
		return nil, err
	}
	pathLength, err := pathLengthForRequest(internal.MaxPathLength, maxPathLength, false)
	if err != nil {
		return nil, err
	}
	dn, err := x509util.ParseName(internal.DN)
	if err != nil {
		return nil, err
	}
	dnDER, err := dn.DER()
	if err != nil {
		return nil, err
	}
	ski, err := subjectKeyID(signer.Public())
	if err != nil {
		return nil, err
	}
	exts, err := caCSRExtensions(pathLength, ski)
	if err != nil {
		return nil, err
	}
	der, err := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{
		RawSubject: dnDER, ExtraExtensions: exts,
		SignatureAlgorithm: x509util.SignatureAlgorithm(x509util.KeyAlgorithm(internal.KeyAlgorithm)),
	}, signer)
	if err != nil {
		return nil, fmt.Errorf("certauthority: creating CA CSR: %w", err)
	}
	return &CSR{CA: ca, CSR: x509util.CSRPEM(der), MaxPathLength: pathLength}, nil
}
