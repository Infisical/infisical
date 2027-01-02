package service

import (
	"bytes"
	"context"
	"log/slog"
	"time"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/domain/platform/gateway/pki"
	"github.com/infisical/api/internal/domain/platform/gateway/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// maxOrgRelayCAAttempts: a first use that lost the instance race signed its org CA with a
// discarded instance CA, so it signs again against the stored one. The instance row never
// changes once written, so the second attempt always settles.
const maxOrgRelayCAAttempts = 2

// Cipher encrypts and decrypts stored CA columns: the KMS root key for the instance relay CA,
// an org's data key for its own.
type Cipher interface {
	Encrypt(plainText []byte) ([]byte, error)
	Decrypt(cipherText []byte) ([]byte, error)
}

// OrgCiphers is the part of KMS that hands out an org's data key cipher.
type OrgCiphers interface {
	OrganizationCipher(ctx context.Context, orgID string) (Cipher, error)
}

type RelayCAStores struct {
	InstanceRelayCAs store.InstanceRelayCAs
	OrgRelayCAs      store.OrgRelayCAs
	Locks            store.Locks
}

type RelayCADeps struct {
	Tx               pgtx.Runner[RelayCAStores]
	Relays           store.Relays
	InstanceRelayCAs store.InstanceRelayCAs
	OrgRelayCAs      store.OrgRelayCAs
	RootCipher       Cipher
	OrgCiphers       OrgCiphers
	Hosts            RelayHosts
}

// RelayCAService issues relay credentials from the relay certificate authorities, creating
// them on first use. Spec: ee/services/relay-ca/service.ts.
type RelayCAService struct {
	logger *slog.Logger
	deps   *RelayCADeps
}

func NewRelayCAService(_ context.Context, logger *slog.Logger, deps *RelayCADeps) *RelayCAService {
	return &RelayCAService{logger: logger, deps: deps}
}

// RelayGatewayCredentials let a gateway open its SSH connection to a relay.
type RelayGatewayCredentials struct {
	RelayHost           string
	ClientSSHCert       string
	ClientSSHPrivateKey string
	ServerCAPublicKey   string
}

func (s *RelayCAService) IssueServerCredentials(ctx context.Context, host string, orgID *string) (*RelayServerCredentials, error) {
	cas, err := s.caSet(ctx, orgID)
	if err != nil {
		return nil, err
	}
	issued, err := pki.IssueRelayServerCredentials(time.Now(), host, orgID, cas)
	if err != nil {
		return nil, errutil.InternalServer("Failed to issue relay credentials").WithErr(err)
	}
	return &RelayServerCredentials{
		PKI: RelayServerPKI{
			ServerCertificate: issued.ServerCertificate, ServerPrivateKey: issued.ServerPrivateKey,
			ClientCertificateChain: issued.ClientCertificateChain,
		},
		SSH: RelayServerSSH{
			ServerCertificate: issued.SSHServerCertificate, ServerPrivateKey: issued.SSHServerPrivateKey,
			ClientCAPublicKey: issued.SSHClientCAPublicKey,
		},
	}, nil
}

// CredentialsForGateway finds the relay by name in the org, then among the instance relays. An
// org relay's certificate also names the gateway, so the relay can route to it by name.
func (s *RelayCAService) CredentialsForGateway(ctx context.Context, relayName, orgID, gatewayID, gatewayName string) (*RelayGatewayCredentials, error) {
	relay, err := s.deps.Relays.FindByName(ctx, relayName, &orgID)
	if err != nil {
		return nil, err
	}
	if relay == nil {
		if relay, err = s.deps.Relays.FindByName(ctx, relayName, nil); err != nil {
			return nil, err
		}
	}
	if relay == nil {
		return nil, errutil.NotFound("Relay not found")
	}
	principals, caOrgID := []string{gatewayID, gatewayName}, &orgID
	if relay.IsInstanceRelay() {
		principals, caOrgID = []string{gatewayID}, nil
	}
	cas, err := s.caSet(ctx, caOrgID)
	if err != nil {
		return nil, err
	}
	issued, err := pki.IssueRelayGatewaySSHCredentials(time.Now(), relayName, principals, cas)
	if err != nil {
		return nil, errutil.InternalServer("Failed to issue relay credentials").WithErr(err)
	}
	return &RelayGatewayCredentials{
		RelayHost: relay.Host(), ClientSSHCert: issued.ClientSSHCert,
		ClientSSHPrivateKey: issued.ClientSSHPrivateKey, ServerCAPublicKey: issued.ServerCAPublicKey,
	}, nil
}

// CredentialsForClient issues from the caller's org CA for an org relay, not the relay's org.
func (s *RelayCAService) CredentialsForClient(ctx context.Context, in RelayClientRequest) (*RelayClientCredentials, error) {
	relay, err := s.deps.Relays.FindByID(ctx, in.RelayID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if relay == nil {
		return nil, errutil.NotFound("Relay not found")
	}
	if err := s.deps.Hosts.AssertRelayHostValid(ctx, relay.Host()); err != nil {
		return nil, err
	}
	caOrgID := &in.OrgID
	if relay.IsInstanceRelay() {
		caOrgID = nil
	}
	cas, err := s.caSet(ctx, caOrgID)
	if err != nil {
		return nil, err
	}
	issued, err := pki.IssueRelayClientCredentials(time.Now(), pki.RelayClientRequest{
		GatewayID: in.GatewayID, GatewayName: in.GatewayName, OrgID: in.OrgID, OrgName: in.OrgName, Duration: in.Duration,
	}, cas)
	if err != nil {
		return nil, errutil.InternalServer("Failed to issue relay credentials").WithErr(err)
	}
	return &RelayClientCredentials{
		RelayHost: relay.Host(), ClientCertificate: issued.ClientCertificate,
		ClientPrivateKey: issued.ClientPrivateKey, ServerCertificateChain: issued.ServerCertificateChain,
	}, nil
}

// caSet is the instance's trust domain when orgID is nil, else the org's.
func (s *RelayCAService) caSet(ctx context.Context, orgID *string) (*pki.RelayCASet, error) {
	if orgID == nil {
		instance, err := s.instanceCASet(ctx)
		if err != nil {
			return nil, err
		}
		return &instance.RelayCASet, nil
	}
	return s.orgCASet(ctx, *orgID)
}

func (s *RelayCAService) decryptInstance(ca *models.InstanceRelayCA) (*pki.InstanceRelayCASet, error) {
	set, err := pki.DecryptInstanceRelayCA(ca, s.deps.RootCipher.Decrypt)
	if err != nil {
		return nil, errutil.InternalServer("Failed to read the relay certificate authority").WithErr(err)
	}
	return set, nil
}

func (s *RelayCAService) newInstanceCA() (*models.InstanceRelayCA, error) {
	ca, err := pki.GenerateInstanceRelayCA(time.Now(), s.deps.RootCipher.Encrypt)
	if err != nil {
		return nil, errutil.InternalServer("Failed to create the relay certificate authority").WithErr(err)
	}
	return ca, nil
}

func (s *RelayCAService) instanceCASet(ctx context.Context) (*pki.InstanceRelayCASet, error) {
	existing, err := s.deps.InstanceRelayCAs.Find(ctx, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if existing != nil {
		return s.decryptInstance(existing)
	}
	// Keys are generated before the transaction opens; the loser of a race reads the winner's row.
	stored, err := s.newInstanceCA()
	if err != nil {
		return nil, err
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, stores RelayCAStores, _ *pgtx.Tx) error {
		if err := stores.Locks.InstanceRelayCAInit(ctx); err != nil {
			return err
		}
		locked, err := stores.InstanceRelayCAs.Find(ctx, pgtx.Primary)
		if err != nil {
			return err
		}
		if locked != nil {
			stored = locked
			return nil
		}
		return stores.InstanceRelayCAs.Insert(ctx, stored)
	})
	if err != nil {
		return nil, err
	}
	return s.decryptInstance(stored)
}

func (s *RelayCAService) orgCASet(ctx context.Context, orgID string) (*pki.RelayCASet, error) {
	cipher, err := s.deps.OrgCiphers.OrganizationCipher(ctx, orgID)
	if err != nil {
		return nil, err
	}
	// Primary: a first use elsewhere may have just written the row.
	stored, err := s.deps.OrgRelayCAs.FindByOrg(ctx, orgID, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if stored == nil {
		knownInstance, err := s.deps.InstanceRelayCAs.Find(ctx, pgtx.Replica)
		if err != nil {
			return nil, err
		}
		if stored, err = s.createOrgCA(ctx, orgID, cipher, knownInstance); err != nil {
			return nil, err
		}
	}
	set, err := pki.DecryptOrgRelayCA(stored, cipher.Decrypt)
	if err != nil {
		return nil, errutil.InternalServer("Failed to read the relay certificate authority").WithErr(err)
	}
	return set, nil
}

// createOrgCA signs the org's CA with the instance CA it knows, then stores both in one
// transaction, taking the locks instance then org. When another caller stored a different
// instance CA first, it signs again against that one.
func (s *RelayCAService) createOrgCA(ctx context.Context, orgID string, cipher Cipher, knownInstance *models.InstanceRelayCA) (*models.OrgRelayCA, error) {
	for attempt := 1; ; attempt++ {
		instance := knownInstance
		if instance == nil {
			var err error
			if instance, err = s.newInstanceCA(); err != nil {
				return nil, err
			}
		}
		instanceSet, err := s.decryptInstance(instance)
		if err != nil {
			return nil, err
		}
		candidate, err := pki.GenerateOrgRelayCA(time.Now(), orgID, instanceSet, cipher.Encrypt)
		if err != nil {
			return nil, errutil.InternalServer("Failed to create the relay certificate authority").WithErr(err)
		}

		var stored *models.OrgRelayCA
		var signedByStaleInstance *models.InstanceRelayCA
		err = s.deps.Tx.Run(ctx, func(ctx context.Context, stores RelayCAStores, _ *pgtx.Tx) error {
			if err := stores.Locks.InstanceRelayCAInit(ctx); err != nil {
				return err
			}
			lockedInstance, err := stores.InstanceRelayCAs.Find(ctx, pgtx.Primary)
			if err != nil {
				return err
			}
			if lockedInstance == nil {
				if err := stores.InstanceRelayCAs.Insert(ctx, instance); err != nil {
					return err
				}
			} else if !bytes.Equal(lockedInstance.EncryptedOrgRelayPKICACertificate, instance.EncryptedOrgRelayPKICACertificate) {
				signedByStaleInstance = lockedInstance
				return nil
			}
			if err := stores.Locks.OrgRelayCAInit(ctx, orgID); err != nil {
				return err
			}
			if stored, err = stores.OrgRelayCAs.FindByOrg(ctx, orgID, pgtx.Primary); err != nil || stored != nil {
				return err
			}
			stored = candidate
			return stores.OrgRelayCAs.Insert(ctx, candidate)
		})
		if err != nil {
			return nil, err
		}
		if stored != nil {
			return stored, nil
		}
		if attempt >= maxOrgRelayCAAttempts {
			return nil, errutil.Conflict("The relay certificate authority changed while it was being created. Try again.")
		}
		knownInstance = signedByStaleInstance
	}
}
