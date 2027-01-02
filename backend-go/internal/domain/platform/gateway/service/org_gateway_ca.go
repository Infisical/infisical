package service

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/domain/platform/gateway/pki"
	"github.com/infisical/api/internal/domain/platform/gateway/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type OrgGatewayCAStores struct {
	OrgGatewayCAs store.OrgGatewayCAs
	Locks         store.Locks
}

type OrgGatewayCADeps struct {
	Tx            pgtx.Runner[OrgGatewayCAStores]
	OrgGatewayCAs store.OrgGatewayCAs
	OrgCiphers    OrgCiphers
}

// OrgGatewayCAService holds each org's gateway certificate authorities: a root, a server CA that
// signs gateway agents and a client CA that signs tunnels. Spec: ee/services/org-gateway-ca/service.ts.
type OrgGatewayCAService struct {
	logger *slog.Logger
	deps   *OrgGatewayCADeps
}

func NewOrgGatewayCAService(_ context.Context, logger *slog.Logger, deps *OrgGatewayCADeps) *OrgGatewayCAService {
	return &OrgGatewayCAService{logger: logger, deps: deps}
}

// GetOrgCAs returns the org's CA set, creating it on first use.
func (s *OrgGatewayCAService) GetOrgCAs(ctx context.Context, orgID string) (*pki.OrgGatewayCASet, error) {
	cipher, err := s.deps.OrgCiphers.OrganizationCipher(ctx, orgID)
	if err != nil {
		return nil, err
	}
	// Primary: a lagging replica would send concurrent first connects off to generate keys the lock then discards.
	stored, err := s.deps.OrgGatewayCAs.FindByOrg(ctx, orgID, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if stored == nil {
		if stored, err = s.create(ctx, orgID, cipher); err != nil {
			return nil, err
		}
	}
	return decryptOrgGatewayCA(stored, cipher)
}

// FindOrgCAs never creates: it fails with the TS "Gateway Config ... not found." error when the
// org never connected a gateway.
func (s *OrgGatewayCAService) FindOrgCAs(ctx context.Context, orgID string) (*pki.OrgGatewayCASet, error) {
	stored, err := s.deps.OrgGatewayCAs.FindByOrg(ctx, orgID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if stored == nil {
		return nil, errutil.NotFound(fmt.Sprintf("Gateway Config for org %s not found.", orgID))
	}
	cipher, err := s.deps.OrgCiphers.OrganizationCipher(ctx, orgID)
	if err != nil {
		return nil, err
	}
	return decryptOrgGatewayCA(stored, cipher)
}

// create generates keys before the transaction; a request that loses the race reads the winner's row.
func (s *OrgGatewayCAService) create(ctx context.Context, orgID string, cipher Cipher) (*models.OrgGatewayCA, error) {
	candidate, err := pki.GenerateOrgGatewayCA(time.Now(), orgID, cipher.Encrypt)
	if err != nil {
		return nil, errutil.InternalServer("Failed to create the gateway certificate authority").WithErr(err)
	}
	stored := candidate
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, stores OrgGatewayCAStores, _ *pgtx.Tx) error {
		if err := stores.Locks.OrgGatewayCAInit(ctx, orgID); err != nil {
			return err
		}
		locked, err := stores.OrgGatewayCAs.FindByOrg(ctx, orgID, pgtx.Primary)
		if err != nil {
			return err
		}
		if locked != nil {
			stored = locked
			return nil
		}
		return stores.OrgGatewayCAs.Insert(ctx, candidate)
	})
	if err != nil {
		return nil, err
	}
	return stored, nil
}

func decryptOrgGatewayCA(ca *models.OrgGatewayCA, cipher Cipher) (*pki.OrgGatewayCASet, error) {
	set, err := pki.DecryptOrgGatewayCA(ca, cipher.Decrypt)
	if err != nil {
		return nil, errutil.InternalServer("Failed to read the gateway certificate authority").WithErr(err)
	}
	return set, nil
}
