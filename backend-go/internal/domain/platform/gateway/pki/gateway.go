package pki

import (
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/json"
	"fmt"
	"net"
	"net/url"
	"time"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
)

// GatewayIdentityURIPrefix names a gateway in its server certificate: the URI SAN is this prefix
// and the gateway id, which a tunnel checks so it cannot land on another gateway.
const GatewayIdentityURIPrefix = "urn:infisical:gateway:"

var (
	// OIDGatewayRoutingInfo, OIDGatewayActor and OIDPamInfo carry JSON in a tunnel client
	// certificate. The gateway trusts only these, never the request, for where a tunnel may go and
	// who opened it.
	OIDGatewayRoutingInfo = asn1.ObjectIdentifier{1, 3, 6, 1, 4, 1, 12345, 100, 1}
	OIDGatewayActor       = asn1.ObjectIdentifier{1, 3, 6, 1, 4, 1, 12345, 100, 2}
	OIDPamInfo            = asn1.ObjectIdentifier{1, 3, 6, 1, 4, 1, 12345, 100, 3}
)

const gatewayServerCertificateTTL = 24 * time.Hour

// OrgGatewayCASet is an org's decrypted gateway CAs: DER certificates, PKCS#8 DER keys and PEM chains.
type OrgGatewayCASet struct {
	RootCAPrivateKey         []byte
	RootCACertificate        []byte
	ServerCAPrivateKey       []byte
	ServerCACertificate      []byte
	ServerCACertificateChain []byte
	ClientCAPrivateKey       []byte
	ClientCACertificate      []byte
	ClientCACertificateChain []byte
}

// GenerateOrgGatewayCA creates an org's gateway root CA and the server and client CAs it signs,
// every column encrypted by encrypt. Slow (three RSA keys), so call it outside a transaction.
func GenerateOrgGatewayCA(now time.Time, orgID string, encrypt Cipher) (*models.OrgGatewayCA, error) {
	root, err := newRootCA(now, org(orgID), commonName("Infisical Gateway Root CA"))
	if err != nil {
		return nil, fmt.Errorf("pki: generating gateway root CA: %w", err)
	}
	server, err := root.newIntermediateCA(now, 0, org(orgID), commonName("Infisical Gateway Server CA"))
	if err != nil {
		return nil, fmt.Errorf("pki: generating gateway server CA: %w", err)
	}
	client, err := root.newIntermediateCA(now, 0, org(orgID), commonName("Infisical Gateway Client CA"))
	if err != nil {
		return nil, fmt.Errorf("pki: generating gateway client CA: %w", err)
	}
	rootKey, err := root.pkcs8()
	if err != nil {
		return nil, err
	}
	serverKey, err := server.pkcs8()
	if err != nil {
		return nil, err
	}
	clientKey, err := client.pkcs8()
	if err != nil {
		return nil, err
	}
	rootChain := []byte(pemChain(root.certificate))
	serverChain, clientChain := rootChain, rootChain
	serverCert, clientCert := server.certificate.Raw, client.certificate.Raw
	rootCert := root.certificate.Raw

	ca := &models.OrgGatewayCA{ID: models.NewCAID(), OrgID: orgID, CreatedAt: now, UpdatedAt: now}
	err = columns(encrypt,
		[2]*[]byte{&rootKey, &ca.EncryptedRootGatewayCAPrivateKey},
		[2]*[]byte{&rootCert, &ca.EncryptedRootGatewayCACertificate},
		[2]*[]byte{&serverKey, &ca.EncryptedGatewayServerCAPrivateKey},
		[2]*[]byte{&serverCert, &ca.EncryptedGatewayServerCACertificate},
		[2]*[]byte{&serverChain, &ca.EncryptedGatewayServerCACertificateChain},
		[2]*[]byte{&clientKey, &ca.EncryptedGatewayClientCAPrivateKey},
		[2]*[]byte{&clientCert, &ca.EncryptedGatewayClientCACertificate},
		[2]*[]byte{&clientChain, &ca.EncryptedGatewayClientCACertificateChain},
	)
	if err != nil {
		return nil, fmt.Errorf("pki: encrypting org gateway CA: %w", err)
	}
	return ca, nil
}

// DecryptOrgGatewayCA decrypts every column of an org's gateway CA set.
func DecryptOrgGatewayCA(ca *models.OrgGatewayCA, decrypt Cipher) (*OrgGatewayCASet, error) {
	set := &OrgGatewayCASet{}
	err := columns(decrypt,
		[2]*[]byte{&ca.EncryptedRootGatewayCAPrivateKey, &set.RootCAPrivateKey},
		[2]*[]byte{&ca.EncryptedRootGatewayCACertificate, &set.RootCACertificate},
		[2]*[]byte{&ca.EncryptedGatewayServerCAPrivateKey, &set.ServerCAPrivateKey},
		[2]*[]byte{&ca.EncryptedGatewayServerCACertificate, &set.ServerCACertificate},
		[2]*[]byte{&ca.EncryptedGatewayServerCACertificateChain, &set.ServerCACertificateChain},
		[2]*[]byte{&ca.EncryptedGatewayClientCAPrivateKey, &set.ClientCAPrivateKey},
		[2]*[]byte{&ca.EncryptedGatewayClientCACertificate, &set.ClientCACertificate},
		[2]*[]byte{&ca.EncryptedGatewayClientCACertificateChain, &set.ClientCACertificateChain},
	)
	if err != nil {
		return nil, fmt.Errorf("pki: decrypting org gateway CA: %w", err)
	}
	return set, nil
}

// GatewayServerCredentials is what a gateway agent serves tunnels with.
type GatewayServerCredentials struct {
	ServerCertificate string
	ServerPrivateKey  string
	// ClientCertificateChain is the client CA and the root: what the gateway trusts tunnel clients by.
	ClientCertificateChain string
}

// IssueGatewayServerCredentials signs a one-day server certificate for the gateway. Its SANs are
// loopback, the gateway's identity URI and, when set, the host of its direct address.
func IssueGatewayServerCredentials(now time.Time, orgID, gatewayID string, directAddress *models.DirectAddress, cas *OrgGatewayCASet) (*GatewayServerCredentials, error) {
	serverCA, err := parseCA(cas.ServerCACertificate, cas.ServerCAPrivateKey)
	if err != nil {
		return nil, err
	}
	root, client, err := parseCertificates(cas.RootCACertificate, cas.ClientCACertificate)
	if err != nil {
		return nil, err
	}
	identity, err := url.Parse(GatewayIdentityURIPrefix + gatewayID)
	if err != nil {
		return nil, fmt.Errorf("pki: gateway identity URI: %w", err)
	}
	template := &x509.Certificate{
		NotBefore:   now.Add(-certClockSkew),
		NotAfter:    now.Add(gatewayServerCertificateTTL).Add(certClockSkew),
		KeyUsage:    x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		DNSNames:    []string{"localhost"},
		IPAddresses: []net.IP{net.ParseIP("127.0.0.1"), net.ParseIP("::1")},
		URIs:        []*url.URL{identity},
	}
	if directAddress != nil {
		if ip := net.ParseIP(directAddress.Host()); ip != nil {
			template.IPAddresses = append(template.IPAddresses, ip)
		} else {
			template.DNSNames = append(template.DNSNames, directAddress.Host())
		}
	}
	if template.ExtraExtensions, err = leafExtensions(oidServerAuth); err != nil {
		return nil, err
	}
	rawSubject, err := subject(org(orgID), commonName("Gateway"))
	if err != nil {
		return nil, err
	}
	certificate, key, err := serverCA.issueLeaf(template, rawSubject)
	if err != nil {
		return nil, fmt.Errorf("pki: issuing gateway server certificate: %w", err)
	}
	return &GatewayServerCredentials{
		ServerCertificate: certificate, ServerPrivateKey: key, ClientCertificateChain: pemChain(client, root),
	}, nil
}

// GatewayClientRequest is one tunnel's client certificate: who opens it and the JSON claims
// (keyed by OID) that bind it.
type GatewayClientRequest struct {
	OrgID     string
	GatewayID string
	ActorType string
	TTL       time.Duration
	Claims    []GatewayClaim
}

// GatewayClaim is a non-critical extension holding JSON.
type GatewayClaim struct {
	OID   asn1.ObjectIdentifier
	Value any
}

// GatewayClientCredentials is the mTLS material a tunnel dials a gateway with.
type GatewayClientCredentials struct {
	ClientCertificate string
	ClientPrivateKey  string
	// ServerCertificateChain is the server CA and the root: what the tunnel trusts the gateway by.
	ServerCertificateChain string
}

// IssueGatewayClientCredentials signs a short-lived tunnel client certificate with the org's client CA.
func IssueGatewayClientCredentials(now time.Time, in GatewayClientRequest, cas *OrgGatewayCASet) (*GatewayClientCredentials, error) {
	clientCA, err := parseCA(cas.ClientCACertificate, cas.ClientCAPrivateKey)
	if err != nil {
		return nil, err
	}
	root, server, err := parseCertificates(cas.RootCACertificate, cas.ServerCACertificate)
	if err != nil {
		return nil, err
	}
	template := &x509.Certificate{
		NotBefore: now.Add(-certClockSkew),
		NotAfter:  now.Add(in.TTL).Add(certClockSkew),
		KeyUsage:  x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment | x509.KeyUsageKeyAgreement,
	}
	if template.ExtraExtensions, err = leafExtensions(oidClientAuth); err != nil {
		return nil, err
	}
	for _, claim := range in.Claims {
		value, err := json.Marshal(claim.Value)
		if err != nil {
			return nil, fmt.Errorf("pki: encoding gateway claim %s: %w", claim.OID, err)
		}
		template.ExtraExtensions = append(template.ExtraExtensions, pkix.Extension{Id: claim.OID, Value: value})
	}
	rawSubject, err := subject(org(in.OrgID), orgUnit("gateway-client"), commonName(in.ActorType+":"+in.GatewayID))
	if err != nil {
		return nil, err
	}
	certificate, key, err := clientCA.issueLeaf(template, rawSubject)
	if err != nil {
		return nil, fmt.Errorf("pki: issuing gateway client certificate: %w", err)
	}
	return &GatewayClientCredentials{
		ClientCertificate: certificate, ClientPrivateKey: key, ServerCertificateChain: pemChain(server, root),
	}, nil
}

func parseCertificates(first, second []byte) (*x509.Certificate, *x509.Certificate, error) {
	a, err := x509.ParseCertificate(first)
	if err != nil {
		return nil, nil, fmt.Errorf("pki: parsing CA certificate: %w", err)
	}
	b, err := x509.ParseCertificate(second)
	if err != nil {
		return nil, nil, fmt.Errorf("pki: parsing CA certificate: %w", err)
	}
	return a, b, nil
}
