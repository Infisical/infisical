package service

import (
	"context"
	"crypto/x509"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/x509util"
)

type CrlView struct {
	ID         uuid.UUID
	Crl        string
	ThisUpdate time.Time
	NextUpdate time.Time
	CrlNumber  *int64
}

// ListCrls returns the CA's CRLs, newest first; a CA has at most one.
func (s *Service) ListCrls(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.CA, []CrlView, error) {
	ca, err := s.loadInternal(ctx, actor, pgtx.Replica, id, ActionRead)
	if err != nil {
		return nil, nil, err
	}
	row, err := s.deps.Store.FindCrl(ctx, pgtx.Replica, ca.ID())
	if err != nil {
		return nil, nil, err
	}
	if row == nil {
		return ca, []CrlView{}, nil
	}
	view, err := s.crlView(ctx, ca, row)
	if err != nil {
		return nil, nil, err
	}
	return ca, []CrlView{*view}, nil
}

func (s *Service) crlView(ctx context.Context, ca *models.CA, row *models.Crl) (*CrlView, error) {
	der, err := s.deps.Keys.Decrypt(ctx, ca.ProjectID(), row.EncryptedCrl)
	if err != nil {
		return nil, err
	}
	crl, err := x509.ParseRevocationList(der)
	if err != nil {
		return nil, err
	}
	view := &CrlView{ID: row.ID, Crl: x509util.CRLPEM(der), ThisUpdate: crl.ThisUpdate, NextUpdate: crl.NextUpdate}
	if crl.NextUpdate.IsZero() && row.NextUpdate != nil {
		view.NextUpdate = *row.NextUpdate
	}
	if crl.Number != nil {
		n := crl.Number.Int64()
		view.CrlNumber = &n
	}
	return view, nil
}

// CrlDER is the public CRL download that the CRL distribution point URL of issued certificates names.
func (s *Service) CrlDER(ctx context.Context, crlID uuid.UUID) ([]byte, error) {
	row, err := s.deps.Store.FindCrlByID(ctx, crlID)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, errutil.NotFound("CRL with ID '%s' not found", crlID)
	}
	ca, err := s.deps.Store.FindByID(ctx, pgtx.Replica, row.CaID)
	if err != nil {
		return nil, err
	}
	if ca == nil || !ca.IsInternal() {
		return nil, errutil.NotFound("Internal CA with ID '%s' not found", row.CaID)
	}
	return s.deps.Keys.Decrypt(ctx, ca.ProjectID(), row.EncryptedCrl)
}
