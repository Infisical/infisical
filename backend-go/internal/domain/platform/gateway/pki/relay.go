package pki

import (
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/json"
	"fmt"
	"net"
	"time"

	"golang.org/x/crypto/ssh"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
)

// oidRelayConnectingGatewayInfo is frozen: relays read the connecting gateway's name from it.
var oidRelayConnectingGatewayInfo = asn1.ObjectIdentifier{1, 3, 6, 1, 4, 1, 12345, 100, 3}

const (
	defaultRelayClientCertTTL = 5 * time.Minute
	relayHostCertTTL          = 30 * 24 * time.Hour
	relayGatewayUserCertTTL   = 24 * time.Hour
	// relaySSHPort is the port of the relay's SSH server, which its host certificate names.
	relaySSHPort = "2222"
)

// RelayCASet is one relay trust domain, decrypted: the instance's or an org's. Certificates are
// DER, PKI keys PKCS#8 DER, chains PEM, SSH keys the text of their key files.
type RelayCASet struct {
	PKIClientCAPrivateKey       []byte
	PKIClientCACertificate      []byte
	PKIClientCACertificateChain []byte
	PKIServerCAPrivateKey       []byte
	PKIServerCACertificate      []byte
	PKIServerCACertificateChain []byte
	SSHClientCAPublicKey        []byte
	SSHClientCAPrivateKey       []byte
	SSHServerCAPublicKey        []byte
	SSHServerCAPrivateKey       []byte
}

// InstanceRelayCASet is the instance's trust domain plus the CA every org relay CA is signed by.
type InstanceRelayCASet struct {
	RelayCASet
	RootRelayPKICACertificate []byte
	OrgRelayPKICAPrivateKey   []byte
	OrgRelayPKICACertificate  []byte
}

// Cipher encrypts or decrypts one stored column.
type Cipher func([]byte) ([]byte, error)

type RelayServerCredentials struct {
	ServerCertificate      string
	ServerPrivateKey       string
	ClientCertificateChain string
	SSHServerCertificate   string
	SSHServerPrivateKey    string
	SSHClientCAPublicKey   string
}

type RelayClientCredentials struct {
	ClientCertificate      string
	ClientPrivateKey       string
	ServerCertificateChain string
}

type RelayGatewaySSHCredentials struct {
	ClientSSHCert       string
	ClientSSHPrivateKey string
	ServerCAPublicKey   string
}

// columns encrypts or decrypts a list of columns in place and stops at the first failure.
func columns(cipher Cipher, pairs ...[2]*[]byte) error {
	for _, pair := range pairs {
		out, err := cipher(*pair[0])
		if err != nil {
			return err
		}
		*pair[1] = out
	}
	return nil
}

// GenerateInstanceRelayCA creates the instance's relay CAs with every column encrypted by
// encrypt. Slow (six RSA keys), so call it outside a transaction.
func GenerateInstanceRelayCA(now time.Time, encrypt Cipher) (*models.InstanceRelayCA, error) {
	root, err := newRootCA(now, org("Infisical"), commonName("Infisical Instance Root Relay CA"))
	if err != nil {
		return nil, fmt.Errorf("pki: instance relay root CA: %w", err)
	}
	orgRelay, err := root.newIntermediateCA(now, 2, org("Infisical"), commonName("Infisical Organization Relay CA"))
	if err != nil {
		return nil, fmt.Errorf("pki: organization relay CA: %w", err)
	}
	instance, err := root.newIntermediateCA(now, 1, org("Infisical"), commonName("Infisical Instance Relay CA"))
	if err != nil {
		return nil, fmt.Errorf("pki: instance relay CA: %w", err)
	}
	client, err := instance.newIntermediateCA(now, 0, org("Infisical"), commonName("Infisical Instance Relay Client CA"))
	if err != nil {
		return nil, fmt.Errorf("pki: instance relay client CA: %w", err)
	}
	server, err := instance.newIntermediateCA(now, 0, org("Infisical"), commonName("Infisical Instance Relay Server CA"))
	if err != nil {
		return nil, fmt.Errorf("pki: instance relay server CA: %w", err)
	}
	sshServer, err := newSSHKeyPair()
	if err != nil {
		return nil, err
	}
	sshClient, err := newSSHKeyPair()
	if err != nil {
		return nil, err
	}
	keys := map[*certificateAuthority][]byte{}
	for _, ca := range []*certificateAuthority{root, orgRelay, instance, client, server} {
		if keys[ca], err = ca.pkcs8(); err != nil {
			return nil, err
		}
	}
	rootChain := []byte(pemChain(root.certificate))
	instanceChain := []byte(pemChain(instance.certificate, root.certificate))
	sshClientPublic, sshClientPrivate := []byte(sshClient.PublicKey), []byte(sshClient.PrivateKey)
	sshServerPublic, sshServerPrivate := []byte(sshServer.PublicKey), []byte(sshServer.PrivateKey)
	rootKey, orgRelayKey, instanceKey, clientKey, serverKey := keys[root], keys[orgRelay], keys[instance], keys[client], keys[server]

	ca := &models.InstanceRelayCA{ID: models.InstanceRelayCAID, CreatedAt: now, UpdatedAt: now}
	err = columns(encrypt,
		[2]*[]byte{&rootKey, &ca.EncryptedRootRelayPKICAPrivateKey},
		[2]*[]byte{&root.certificate.Raw, &ca.EncryptedRootRelayPKICACertificate},
		[2]*[]byte{&orgRelayKey, &ca.EncryptedOrgRelayPKICAPrivateKey},
		[2]*[]byte{&orgRelay.certificate.Raw, &ca.EncryptedOrgRelayPKICACertificate},
		[2]*[]byte{&rootChain, &ca.EncryptedOrgRelayPKICACertificateChain},
		[2]*[]byte{&instanceKey, &ca.EncryptedInstanceRelayPKICAPrivateKey},
		[2]*[]byte{&instance.certificate.Raw, &ca.EncryptedInstanceRelayPKICACertificate},
		[2]*[]byte{&rootChain, &ca.EncryptedInstanceRelayPKICACertificateChain},
		[2]*[]byte{&clientKey, &ca.EncryptedInstanceRelayPKIClientCAPrivateKey},
		[2]*[]byte{&client.certificate.Raw, &ca.EncryptedInstanceRelayPKIClientCACertificate},
		[2]*[]byte{&instanceChain, &ca.EncryptedInstanceRelayPKIClientCACertificateChain},
		[2]*[]byte{&serverKey, &ca.EncryptedInstanceRelayPKIServerCAPrivateKey},
		[2]*[]byte{&server.certificate.Raw, &ca.EncryptedInstanceRelayPKIServerCACertificate},
		[2]*[]byte{&instanceChain, &ca.EncryptedInstanceRelayPKIServerCACertificateChain},
		[2]*[]byte{&sshClientPublic, &ca.EncryptedInstanceRelaySSHClientCAPublicKey},
		[2]*[]byte{&sshClientPrivate, &ca.EncryptedInstanceRelaySSHClientCAPrivateKey},
		[2]*[]byte{&sshServerPublic, &ca.EncryptedInstanceRelaySSHServerCAPublicKey},
		[2]*[]byte{&sshServerPrivate, &ca.EncryptedInstanceRelaySSHServerCAPrivateKey},
	)
	if err != nil {
		return nil, fmt.Errorf("pki: encrypting instance relay CA: %w", err)
	}
	return ca, nil
}

// GenerateOrgRelayCA creates one org's relay CAs, signed by the instance's organization relay
// CA, with every column encrypted by encrypt. Slow, so call it outside a transaction.
func GenerateOrgRelayCA(now time.Time, orgID string, instance *InstanceRelayCASet, encrypt Cipher) (*models.OrgRelayCA, error) {
	orgRelay, err := parseCA(instance.OrgRelayPKICACertificate, instance.OrgRelayPKICAPrivateKey)
	if err != nil {
		return nil, err
	}
	root, err := x509.ParseCertificate(instance.RootRelayPKICACertificate)
	if err != nil {
		return nil, fmt.Errorf("pki: parsing relay root CA: %w", err)
	}
	client, err := orgRelay.newIntermediateCA(now, 0, org(orgID), commonName("Infisical Org Relay Client CA"))
	if err != nil {
		return nil, fmt.Errorf("pki: org relay client CA: %w", err)
	}
	sshServer, err := newSSHKeyPair()
	if err != nil {
		return nil, err
	}
	sshClient, err := newSSHKeyPair()
	if err != nil {
		return nil, err
	}
	server, err := orgRelay.newIntermediateCA(now, 0, org(orgID), commonName("Infisical Org Relay Server CA"))
	if err != nil {
		return nil, fmt.Errorf("pki: org relay server CA: %w", err)
	}
	clientKey, err := client.pkcs8()
	if err != nil {
		return nil, err
	}
	serverKey, err := server.pkcs8()
	if err != nil {
		return nil, err
	}
	chain := []byte(pemChain(orgRelay.certificate, root))
	sshClientPublic, sshClientPrivate := []byte(sshClient.PublicKey), []byte(sshClient.PrivateKey)
	sshServerPublic, sshServerPrivate := []byte(sshServer.PublicKey), []byte(sshServer.PrivateKey)

	ca := &models.OrgRelayCA{ID: models.NewCAID(), OrgID: orgID, CreatedAt: now, UpdatedAt: now}
	err = columns(encrypt,
		[2]*[]byte{&clientKey, &ca.EncryptedRelayPKIClientCAPrivateKey},
		[2]*[]byte{&client.certificate.Raw, &ca.EncryptedRelayPKIClientCACertificate},
		[2]*[]byte{&chain, &ca.EncryptedRelayPKIClientCACertificateChain},
		[2]*[]byte{&serverKey, &ca.EncryptedRelayPKIServerCAPrivateKey},
		[2]*[]byte{&server.certificate.Raw, &ca.EncryptedRelayPKIServerCACertificate},
		[2]*[]byte{&chain, &ca.EncryptedRelayPKIServerCACertificateChain},
		[2]*[]byte{&sshClientPublic, &ca.EncryptedRelaySSHClientCAPublicKey},
		[2]*[]byte{&sshClientPrivate, &ca.EncryptedRelaySSHClientCAPrivateKey},
		[2]*[]byte{&sshServerPublic, &ca.EncryptedRelaySSHServerCAPublicKey},
		[2]*[]byte{&sshServerPrivate, &ca.EncryptedRelaySSHServerCAPrivateKey},
	)
	if err != nil {
		return nil, fmt.Errorf("pki: encrypting org relay CA: %w", err)
	}
	return ca, nil
}

// DecryptInstanceRelayCA returns the parts of the instance relay CA that credentials and org
// CAs are issued from.
func DecryptInstanceRelayCA(ca *models.InstanceRelayCA, decrypt Cipher) (*InstanceRelayCASet, error) {
	set := &InstanceRelayCASet{}
	err := columns(decrypt,
		[2]*[]byte{&ca.EncryptedRootRelayPKICACertificate, &set.RootRelayPKICACertificate},
		[2]*[]byte{&ca.EncryptedOrgRelayPKICAPrivateKey, &set.OrgRelayPKICAPrivateKey},
		[2]*[]byte{&ca.EncryptedOrgRelayPKICACertificate, &set.OrgRelayPKICACertificate},
		[2]*[]byte{&ca.EncryptedInstanceRelayPKIClientCAPrivateKey, &set.PKIClientCAPrivateKey},
		[2]*[]byte{&ca.EncryptedInstanceRelayPKIClientCACertificate, &set.PKIClientCACertificate},
		[2]*[]byte{&ca.EncryptedInstanceRelayPKIClientCACertificateChain, &set.PKIClientCACertificateChain},
		[2]*[]byte{&ca.EncryptedInstanceRelayPKIServerCAPrivateKey, &set.PKIServerCAPrivateKey},
		[2]*[]byte{&ca.EncryptedInstanceRelayPKIServerCACertificate, &set.PKIServerCACertificate},
		[2]*[]byte{&ca.EncryptedInstanceRelayPKIServerCACertificateChain, &set.PKIServerCACertificateChain},
		[2]*[]byte{&ca.EncryptedInstanceRelaySSHClientCAPublicKey, &set.SSHClientCAPublicKey},
		[2]*[]byte{&ca.EncryptedInstanceRelaySSHClientCAPrivateKey, &set.SSHClientCAPrivateKey},
		[2]*[]byte{&ca.EncryptedInstanceRelaySSHServerCAPublicKey, &set.SSHServerCAPublicKey},
		[2]*[]byte{&ca.EncryptedInstanceRelaySSHServerCAPrivateKey, &set.SSHServerCAPrivateKey},
	)
	if err != nil {
		return nil, fmt.Errorf("pki: decrypting instance relay CA: %w", err)
	}
	return set, nil
}

func DecryptOrgRelayCA(ca *models.OrgRelayCA, decrypt Cipher) (*RelayCASet, error) {
	set := &RelayCASet{}
	err := columns(decrypt,
		[2]*[]byte{&ca.EncryptedRelayPKIClientCAPrivateKey, &set.PKIClientCAPrivateKey},
		[2]*[]byte{&ca.EncryptedRelayPKIClientCACertificate, &set.PKIClientCACertificate},
		[2]*[]byte{&ca.EncryptedRelayPKIClientCACertificateChain, &set.PKIClientCACertificateChain},
		[2]*[]byte{&ca.EncryptedRelayPKIServerCAPrivateKey, &set.PKIServerCAPrivateKey},
		[2]*[]byte{&ca.EncryptedRelayPKIServerCACertificate, &set.PKIServerCACertificate},
		[2]*[]byte{&ca.EncryptedRelayPKIServerCACertificateChain, &set.PKIServerCACertificateChain},
		[2]*[]byte{&ca.EncryptedRelaySSHClientCAPublicKey, &set.SSHClientCAPublicKey},
		[2]*[]byte{&ca.EncryptedRelaySSHClientCAPrivateKey, &set.SSHClientCAPrivateKey},
		[2]*[]byte{&ca.EncryptedRelaySSHServerCAPublicKey, &set.SSHServerCAPublicKey},
		[2]*[]byte{&ca.EncryptedRelaySSHServerCAPrivateKey, &set.SSHServerCAPrivateKey},
	)
	if err != nil {
		return nil, fmt.Errorf("pki: decrypting org relay CA: %w", err)
	}
	return set, nil
}

// IssueRelayServerCredentials returns a one-day server certificate for the relay's TLS listener
// and a 30-day SSH host certificate. orgID is nil for an instance relay.
func IssueRelayServerCredentials(now time.Time, host string, orgID *string, cas *RelayCASet) (*RelayServerCredentials, error) {
	serverCA, err := parseCA(cas.PKIServerCACertificate, cas.PKIServerCAPrivateKey)
	if err != nil {
		return nil, err
	}
	organization := "Infisical"
	if orgID != nil {
		organization = *orgID
	}
	rawSubject, err := subject(commonName(host), org(organization), orgUnit("Relay"))
	if err != nil {
		return nil, err
	}
	extensions, err := leafExtensions(oidServerAuth)
	if err != nil {
		return nil, err
	}
	template := &x509.Certificate{
		NotBefore: now.Add(-certClockSkew), NotAfter: now.AddDate(0, 0, 1).Add(certClockSkew),
		KeyUsage:        x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtraExtensions: extensions,
	}
	if ip := net.ParseIP(host); ip != nil {
		template.IPAddresses = []net.IP{ip}
	} else {
		template.DNSNames = []string{host}
	}
	certificate, key, err := serverCA.issueLeaf(template, rawSubject)
	if err != nil {
		return nil, fmt.Errorf("pki: relay server certificate: %w", err)
	}

	hostKey, err := newSSHKeyPair()
	if err != nil {
		return nil, err
	}
	hostCertificate, err := signSSHCert(now, sshCertRequest{
		caPrivateKey: string(cas.SSHServerCAPrivateKey), publicKey: hostKey.PublicKey, keyID: "relay-server",
		principals: []string{host + ":" + relaySSHPort}, certType: ssh.HostCert, ttl: relayHostCertTTL,
	})
	if err != nil {
		return nil, fmt.Errorf("pki: relay SSH host certificate: %w", err)
	}
	return &RelayServerCredentials{
		ServerCertificate: certificate, ServerPrivateKey: key,
		ClientCertificateChain: certificateToPEM(cas.PKIClientCACertificate) + "\n" + string(cas.PKIClientCACertificateChain),
		SSHServerCertificate:   hostCertificate, SSHServerPrivateKey: hostKey.PrivateKey,
		SSHClientCAPublicKey: string(cas.SSHClientCAPublicKey),
	}, nil
}

type RelayClientRequest struct {
	GatewayID   string
	GatewayName string
	OrgID       string
	OrgName     string
	// Duration is how long the certificate is valid; zero means five minutes.
	Duration time.Duration
}

// IssueRelayClientCredentials returns a short-lived client certificate a gateway or the platform
// presents to the relay. It names the connecting gateway in oidRelayConnectingGatewayInfo.
func IssueRelayClientCredentials(now time.Time, in RelayClientRequest, cas *RelayCASet) (*RelayClientCredentials, error) {
	clientCA, err := parseCA(cas.PKIClientCACertificate, cas.PKIClientCAPrivateKey)
	if err != nil {
		return nil, err
	}
	rawSubject, err := subject(org(in.OrgName+"-"+in.OrgID), orgUnit("relay-client"), commonName(in.GatewayID))
	if err != nil {
		return nil, err
	}
	extensions, err := leafExtensions(oidClientAuth)
	if err != nil {
		return nil, err
	}
	gatewayInfo, err := json.Marshal(struct {
		Name string `json:"name"`
	}{in.GatewayName})
	if err != nil {
		return nil, err
	}
	extensions = append(extensions, pkix.Extension{Id: oidRelayConnectingGatewayInfo, Value: gatewayInfo})
	duration := in.Duration
	if duration == 0 {
		duration = defaultRelayClientCertTTL
	}
	certificate, key, err := clientCA.issueLeaf(&x509.Certificate{
		NotBefore: now.Add(-certClockSkew), NotAfter: now.Add(duration + certClockSkew),
		KeyUsage:        x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment | x509.KeyUsageKeyAgreement,
		ExtraExtensions: extensions,
	}, rawSubject)
	if err != nil {
		return nil, fmt.Errorf("pki: relay client certificate: %w", err)
	}
	return &RelayClientCredentials{
		ClientCertificate: certificate, ClientPrivateKey: key,
		ServerCertificateChain: certificateToPEM(cas.PKIServerCACertificate) + "\n" + string(cas.PKIServerCACertificateChain),
	}, nil
}

// IssueRelayGatewaySSHCredentials returns a one-day SSH user certificate a gateway presents to
// the relay's SSH server.
func IssueRelayGatewaySSHCredentials(now time.Time, relayName string, principals []string, cas *RelayCASet) (*RelayGatewaySSHCredentials, error) {
	key, err := newSSHKeyPair()
	if err != nil {
		return nil, err
	}
	certificate, err := signSSHCert(now, sshCertRequest{
		caPrivateKey: string(cas.SSHClientCAPrivateKey), publicKey: key.PublicKey, keyID: "client-" + relayName,
		principals: principals, certType: ssh.UserCert, ttl: relayGatewayUserCertTTL,
	})
	if err != nil {
		return nil, fmt.Errorf("pki: relay gateway SSH certificate: %w", err)
	}
	return &RelayGatewaySSHCredentials{
		ClientSSHCert: certificate, ClientSSHPrivateKey: key.PrivateKey, ServerCAPublicKey: string(cas.SSHServerCAPublicKey),
	}, nil
}
