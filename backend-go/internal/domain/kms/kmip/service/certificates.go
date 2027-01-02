package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/kms/kmip/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/crypto/pqc"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// hierarchy returns the organization's KMIP certificate authorities, creating them on first use.
// Creation runs under an organization-scoped advisory lock so two first requests share one set.
func (s *Service) hierarchy(ctx context.Context, orgID uuid.UUID) (*models.Hierarchy, error) {
	cipher, err := s.deps.OrgCiphers.OrganizationCipher(ctx, orgID)
	if err != nil {
		return nil, err
	}
	var config *models.OrgConfig
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		var err error
		if config, err = st.Kmip.FindOrgConfig(ctx, orgID); err != nil || config != nil {
			return err
		}
		if err := st.Kmip.LockOrgInit(ctx, orgID); err != nil {
			return errutil.DatabaseErr("Failed to initialize KMIP").WithErrf("kmip: lock org init: %w", err)
		}
		if config, err = st.Kmip.FindOrgConfig(ctx, orgID); err != nil || config != nil {
			return err
		}
		created, err := models.NewHierarchy(orgID, models.DefaultCAKeyAlgorithm, s.deps.Now())
		if err != nil {
			return errutil.InternalServer("Failed to initialize KMIP").WithErrf("kmip: create hierarchy: %w", err)
		}
		sealed, err := sealHierarchy(cipher, orgID, created)
		if err != nil {
			return errutil.InternalServer("Failed to initialize KMIP").WithErrf("kmip: encrypt hierarchy: %w", err)
		}
		config, err = st.Kmip.CreateOrgConfig(ctx, sealed)
		return err
	})
	if err != nil {
		return nil, err
	}
	opened, err := openHierarchy(cipher, config)
	if err != nil {
		return nil, errutil.InternalServer("Failed to load KMIP certificate authorities").WithErrf("kmip: decrypt hierarchy: %w", err)
	}
	return opened, nil
}

func sealHierarchy(cipher Cipher, orgID uuid.UUID, h *models.Hierarchy) (*models.OrgConfig, error) {
	var firstErr error
	seal := func(plain []byte) []byte {
		sealed, err := cipher.Encrypt(plain)
		if err != nil && firstErr == nil {
			firstErr = err
		}
		return sealed
	}
	config := &models.OrgConfig{
		OrgID: orgID, CAKeyAlgorithm: h.CAKeyAlgorithm,
		RootCAIssuedAt: h.Root.IssuedAt, RootCAExpiration: h.Root.Expiration, RootCASerialNumber: h.Root.SerialNumber,
		EncryptedRootCACertificate: seal(h.Root.CertificateDER), EncryptedRootCAPrivateKey: seal(h.Root.PrivateKeyDER),
		ServerCAIssuedAt: h.Server.IssuedAt, ServerCAExpiration: h.Server.Expiration, ServerCASerialNumber: h.Server.SerialNumber,
		EncryptedServerCACertificate: seal(h.Server.CertificateDER), EncryptedServerCAChain: seal([]byte(h.Server.ChainPEM)),
		EncryptedServerCAPrivateKey: seal(h.Server.PrivateKeyDER),
		ClientCAIssuedAt:            h.Client.IssuedAt, ClientCAExpiration: h.Client.Expiration, ClientCASerialNumber: h.Client.SerialNumber,
		EncryptedClientCACertificate: seal(h.Client.CertificateDER), EncryptedClientCAChain: seal([]byte(h.Client.ChainPEM)),
		EncryptedClientCAPrivateKey: seal(h.Client.PrivateKeyDER),
	}
	return config, firstErr
}

func openHierarchy(cipher Cipher, c *models.OrgConfig) (*models.Hierarchy, error) {
	var firstErr error
	open := func(sealed []byte) []byte {
		plain, err := cipher.Decrypt(sealed)
		if err != nil && firstErr == nil {
			firstErr = err
		}
		return plain
	}
	h := &models.Hierarchy{
		CAKeyAlgorithm: c.CAKeyAlgorithm,
		Root: models.Authority{
			CertificateDER: open(c.EncryptedRootCACertificate), PrivateKeyDER: open(c.EncryptedRootCAPrivateKey),
			SerialNumber: c.RootCASerialNumber, IssuedAt: c.RootCAIssuedAt, Expiration: c.RootCAExpiration,
		},
		Server: models.Authority{
			CertificateDER: open(c.EncryptedServerCACertificate), PrivateKeyDER: open(c.EncryptedServerCAPrivateKey),
			ChainPEM: string(open(c.EncryptedServerCAChain)), SerialNumber: c.ServerCASerialNumber,
			IssuedAt: c.ServerCAIssuedAt, Expiration: c.ServerCAExpiration,
		},
		Client: models.Authority{
			CertificateDER: open(c.EncryptedClientCACertificate), PrivateKeyDER: open(c.EncryptedClientCAPrivateKey),
			ChainPEM: string(open(c.EncryptedClientCAChain)), SerialNumber: c.ClientCASerialNumber,
			IssuedAt: c.ClientCAIssuedAt, Expiration: c.ClientCAExpiration,
		},
	}
	return h, firstErr
}

type CreateClientCertificateInput struct {
	ClientID uuid.UUID
	TTL      string
	// KeyAlgorithm is the key to generate; empty when the caller sends a CSR.
	KeyAlgorithm models.KeyAlgorithm
	CSR          string
}

type ClientCertificate struct {
	SerialNumber     string
	Certificate      string
	CertificateChain string
	ProjectID        string
	// PrivateKey is empty when the certificate was issued from a CSR.
	PrivateKey string
}

func (s *Service) CreateClientCertificate(ctx context.Context, actor *auth.Identity, in CreateClientCertificateInput) (*ClientCertificate, error) {
	client, err := s.deps.Store.FindClient(ctx, in.ClientID)
	if err != nil {
		return nil, err
	}
	if client == nil {
		return nil, clientNotFound(in.ClientID)
	}
	if !s.deps.License.HasKmip(ctx, actor.OrgID) {
		return nil, errutil.BadRequest("Failed to create KMIP client. Upgrade your plan to enterprise.")
	}
	if err := s.deps.ProjectPermission.AssertKmip(ctx, actor, client.ProjectID, ActionGenerateClientCertificates); err != nil {
		return nil, err
	}
	authorities, err := s.hierarchy(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	ttl, err := models.ParseTTL(in.TTL)
	if err != nil {
		return nil, errutil.BadRequest("TTL must be a valid duration of at least 1 hour (e.g. 12h, 30d, 1y)")
	}

	var issued *models.IssuedCertificate
	if in.CSR != "" {
		csr, parseErr := models.ParseCSR(in.CSR)
		if parseErr != nil {
			// The TS service lets the PKCS#10 parser throw, so malformed input is an unhandled 500.
			return nil, errutil.InternalServer("Failed to parse CSR").WithErrf("kmip.CreateClientCertificate(clientId=%s): %w", client.ID, parseErr)
		}
		verifyPostQuantum := func(requestDER []byte) (bool, error) {
			return pqc.VerifyCertificateRequestSignature(ctx, requestDER)
		}
		issued, err = authorities.Client.SignClientCSR(client.ID, client.ProjectID, csr, verifyPostQuantum, s.deps.Now(), ttl)
	} else {
		if in.KeyAlgorithm == "" {
			return nil, errutil.BadRequest("keyAlgorithm is required when not providing a CSR")
		}
		key, keyErr := generateSubjectKey(ctx, in.KeyAlgorithm)
		if keyErr != nil {
			return nil, issuanceError(keyErr)
		}
		issued, err = authorities.Client.IssueClientCertificate(client.ID, client.ProjectID, key, s.deps.Now(), ttl)
	}
	if err != nil {
		return nil, issuanceError(err)
	}
	if err := s.deps.Store.CreateClientCertificate(ctx, &models.ClientCertificate{
		ClientID: client.ID, KeyAlgorithm: issued.KeyAlgorithm, IssuedAt: issued.IssuedAt,
		Expiration: issued.Expiration, SerialNumber: issued.SerialNumber,
	}); err != nil {
		return nil, err
	}
	return &ClientCertificate{
		SerialNumber: issued.SerialNumber,
		Certificate:  models.CertificatePEM(issued.CertificateDER),
		// The TS service returns the server intermediate here, not the client one; KMIP clients use
		// this chain to trust the KMIP server they connect to.
		CertificateChain: models.ChainPEM(authorities.Server.CertificateDER, authorities.Root.CertificateDER),
		ProjectID:        client.ProjectID,
		PrivateKey:       issued.PrivateKeyPEM,
	}, nil
}

type ServerCertificateInput struct {
	OrgID        uuid.UUID
	TTL          string
	CommonName   string
	AltNames     string
	KeyAlgorithm models.KeyAlgorithm
}

type ServerCertificate struct {
	SerialNumber     string
	PrivateKey       string
	Certificate      string
	CertificateChain string
}

// GenerateServerCertificate issues a server certificate from the organization's server intermediate
// and records it, encrypted, so a later session can be matched to it by serial number.
func (s *Service) GenerateServerCertificate(ctx context.Context, in ServerCertificateInput) (*ServerCertificate, error) {
	if !s.deps.License.HasKmip(ctx, in.OrgID) {
		return nil, errutil.BadRequest("Failed to generate KMIP server certificate. Upgrade your plan to enterprise.")
	}
	authorities, err := s.hierarchy(ctx, in.OrgID)
	if err != nil {
		return nil, err
	}
	cipher, err := s.deps.OrgCiphers.OrganizationCipher(ctx, in.OrgID)
	if err != nil {
		return nil, err
	}
	ttl, err := models.ParseTTL(in.TTL)
	if err != nil {
		return nil, errutil.BadRequest("KMIP server certificate TTL '%s' is not a valid duration.", in.TTL)
	}
	key, err := generateSubjectKey(ctx, in.KeyAlgorithm)
	if err != nil {
		return nil, issuanceError(err)
	}
	issued, err := authorities.Server.IssueServerCertificate(in.CommonName, in.AltNames, key, s.deps.Now(), ttl)
	if err != nil {
		return nil, issuanceError(err)
	}
	chain := models.ChainPEM(authorities.Server.CertificateDER) + "\n" + authorities.Server.ChainPEM
	encryptedCertificate, err := cipher.Encrypt(issued.CertificateDER)
	if err != nil {
		return nil, errutil.InternalServer("Failed to issue KMIP certificate").WithErrf("kmip: encrypt server certificate: %w", err)
	}
	encryptedChain, err := cipher.Encrypt([]byte(chain))
	if err != nil {
		return nil, errutil.InternalServer("Failed to issue KMIP certificate").WithErrf("kmip: encrypt server chain: %w", err)
	}
	if err := s.deps.Store.CreateServerCertificate(ctx, &models.ServerCertificate{
		OrgID: in.OrgID, KeyAlgorithm: in.KeyAlgorithm, IssuedAt: issued.IssuedAt, Expiration: issued.Expiration,
		SerialNumber: issued.SerialNumber, CommonName: in.CommonName, AltNames: in.AltNames,
		EncryptedCertificate: encryptedCertificate, EncryptedChain: encryptedChain,
	}); err != nil {
		return nil, err
	}
	return &ServerCertificate{
		SerialNumber: issued.SerialNumber, PrivateKey: issued.PrivateKeyPEM,
		Certificate: models.CertificatePEM(issued.CertificateDER), CertificateChain: chain,
	}, nil
}

type RegisterServerInput struct {
	HostnamesOrIPs string
	// CommonName defaults to "kmip-server".
	CommonName string
	// KeyAlgorithm defaults to the algorithm of the organization's certificate authorities.
	KeyAlgorithm models.KeyAlgorithm
	TTL          string
}

type ServerRegistration struct {
	ServerCertificateSerialNumber string
	ClientCertificateChain        string
	PrivateKey                    string
	Certificate                   string
	CertificateChain              string
}

// DefaultServerCommonName is the subject of a server certificate whose caller names none.
const DefaultServerCommonName = "kmip-server"

// RegisterServer issues the TLS certificate a KMIP server presents to its clients, with the chain
// it needs to verify theirs. A KMIP server's own access token is its authorization; any other actor
// needs the organization's KMIP proxy permission.
func (s *Service) RegisterServer(ctx context.Context, actor *auth.Identity, in RegisterServerInput) (*ServerRegistration, error) {
	// The floor is enforced here rather than per route, since both enrollment paths issue through this.
	ttl, err := models.ParseTTL(in.TTL)
	if err != nil {
		return nil, errutil.BadRequest("KMIP server certificate TTL '%s' is not a valid duration.", in.TTL)
	}
	if ttl < models.MinServerCertTTL {
		return nil, errutil.BadRequest("KMIP server certificate TTL '%s' is below the 1 hour minimum. Update the server's TTL before connecting.", in.TTL)
	}
	if actor.Actor != auth.ActorTypeKmipServer {
		if err := s.deps.OrgPermission.AssertKmipProxy(ctx, actor); err != nil {
			return nil, err
		}
	}
	if !s.deps.License.HasKmip(ctx, actor.OrgID) {
		return nil, errutil.BadRequest("Failed to register KMIP server. Upgrade your plan to enterprise.")
	}
	authorities, err := s.hierarchy(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	commonName, keyAlgorithm := in.CommonName, in.KeyAlgorithm
	if commonName == "" {
		commonName = DefaultServerCommonName
	}
	if keyAlgorithm == "" {
		keyAlgorithm = authorities.CAKeyAlgorithm
	}
	certificate, err := s.GenerateServerCertificate(ctx, ServerCertificateInput{
		OrgID: actor.OrgID, CommonName: commonName, AltNames: in.HostnamesOrIPs, KeyAlgorithm: keyAlgorithm, TTL: in.TTL,
	})
	if err != nil {
		return nil, err
	}
	return &ServerRegistration{
		ServerCertificateSerialNumber: certificate.SerialNumber,
		ClientCertificateChain:        models.ChainPEM(authorities.Client.CertificateDER, authorities.Root.CertificateDER),
		PrivateKey:                    certificate.PrivateKey,
		Certificate:                   certificate.Certificate,
		CertificateChain:              certificate.CertificateChain,
	}, nil
}

type ServerPublicKey struct {
	PublicKey    string
	KeyAlgorithm models.KeyAlgorithm
}

func (s *Service) ServerCertificateBySerialNumber(ctx context.Context, orgID uuid.UUID, serialNumber string) (*ServerPublicKey, error) {
	certificate, err := s.deps.Store.FindServerCertificateBySerials(ctx, orgID, []string{serialNumber})
	if err != nil {
		return nil, err
	}
	if certificate == nil {
		return nil, errutil.NotFound("Server certificate not found")
	}
	cipher, err := s.deps.OrgCiphers.OrganizationCipher(ctx, orgID)
	if err != nil {
		return nil, err
	}
	der, err := cipher.Decrypt(certificate.EncryptedCertificate)
	if err != nil {
		return nil, errutil.InternalServer("Failed to load KMIP server certificate").WithErrf("kmip: decrypt server certificate: %w", err)
	}
	publicKey, err := models.PublicKeyPEM(der)
	if err != nil {
		return nil, errutil.InternalServer("Failed to load KMIP server certificate").WithErrf("kmip: parse server certificate: %w", err)
	}
	return &ServerPublicKey{PublicKey: publicKey, KeyAlgorithm: certificate.KeyAlgorithm}, nil
}

type SessionCertificates struct {
	OrgID                         uuid.UUID
	ClientID                      uuid.UUID
	ClientCertificateSerialNumber string
	ServerCertificateSerialNumber string
}

// ValidateSessionCertificates checks that the certificates a relayed KMIP session presented were
// issued by this organization, and the client's to the client it claims to be. Revocation is out
// of scope until KMIP certificates gain a revocation model.
func (s *Service) ValidateSessionCertificates(ctx context.Context, in SessionCertificates) error {
	var serverCertificate *models.ServerCertificate
	if candidates := models.SerialNumberCandidates(in.ServerCertificateSerialNumber); len(candidates) > 0 {
		var err error
		if serverCertificate, err = s.deps.Store.FindServerCertificateBySerials(ctx, in.OrgID, candidates); err != nil {
			return err
		}
	}
	if serverCertificate == nil {
		return errutil.Forbidden("Invalid KMIP server certificate")
	}
	var clientCertificate *models.ClientCertificate
	if candidates := models.SerialNumberCandidates(in.ClientCertificateSerialNumber); len(candidates) > 0 {
		var err error
		if clientCertificate, err = s.deps.Store.FindClientCertificateBySerials(ctx, candidates); err != nil {
			return err
		}
	}
	if clientCertificate == nil || !clientCertificate.IssuedTo(in.ClientID) {
		return errutil.Forbidden("Client certificate does not match the specified KMIP client")
	}
	if clientCertificate.ExpiredAt(s.deps.Now()) {
		return errutil.Forbidden("Client certificate has expired")
	}
	return nil
}

// generateSubjectKey generates the key pair a leaf certificate is issued for. ML-DSA and SLH-DSA
// keys come from the PQC OpenSSL build, as in the TS backend.
func generateSubjectKey(ctx context.Context, algorithm models.KeyAlgorithm) (*models.SubjectKey, error) {
	if !algorithm.IsPostQuantum() {
		return models.NewClassicalSubjectKey(algorithm)
	}
	private, public, err := pqc.GenerateKey(ctx, string(algorithm))
	if err != nil {
		return nil, err
	}
	return models.NewPostQuantumSubjectKey(algorithm, public.DER, private.DER)
}
