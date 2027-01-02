package server

import (
	"context"
	"crypto/x509"
	"encoding/pem"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	scephandler "github.com/infisical/api/internal/domain/certificates/scep/handler"
	scepservice "github.com/infisical/api/internal/domain/certificates/scep/service"
	scepstore "github.com/infisical/api/internal/domain/certificates/scep/store"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *scephandler.Handler
	RegisterDomain(Domain{
		Name: "certificates/scep",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := scepservice.New(ctx, w.Logger, &scepservice.Deps{
				Store: scepstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				CAs:   scepCAs{w},
				Plans: scepPlans{w},
			})
			handler = scephandler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/scep", handler.Register)
		},
	})
}

// TODO(port): ca-internal — CAs are read directly until that unit exposes a service.
type scepCAs struct{ w *Wiring }

func (c scepCAs) FindCA(ctx context.Context, caID uuid.UUID) (*scepservice.CA, error) {
	var ca scepservice.CA
	var internalID, activeCertID *uuid.UUID
	err := c.w.Infra.DB.Replica().QueryRow(ctx, `
		SELECT ca."projectId", ica.id, ica."activeCaCertId"
		FROM certificate_authorities ca LEFT JOIN internal_certificate_authorities ica ON ica."caId" = ca.id
		WHERE ca.id = @id`, pgx.NamedArgs{"id": caID}).Scan(&ca.ProjectID, &internalID, &activeCertID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find certificate authority").WithErrf("scepCAs.FindCA(id=%s): %w", caID, err)
	}
	ca.Internal = internalID != nil
	if !ca.Internal || activeCertID == nil {
		return &ca, nil
	}
	certs, err := loadInternalCACertificates(ctx, c.w, caID, true)
	if err != nil || len(certs) == 0 {
		return &ca, err
	}
	ca.Certificate, ca.ChainPEM = certs[0].Certificate, certs[0].ChainPEM
	// Go cannot parse composite (post-quantum hybrid) certificates, so one that fails to parse is one SCEP cannot use.
	ca.Unsupported = !allCertificatesParse(ca.Certificate, ca.ChainPEM)
	return &ca, nil
}

func allCertificatesParse(der []byte, chainPEM string) bool {
	if _, err := x509.ParseCertificate(der); err != nil {
		return false
	}
	rest := []byte(chainPEM)
	for {
		var block *pem.Block
		block, rest = pem.Decode(rest)
		if block == nil {
			return true
		}
		if _, err := x509.ParseCertificate(block.Bytes); block.Type == "CERTIFICATE" && err != nil {
			return false
		}
	}
}

type scepPlans struct{ w *Wiring }

func (p scepPlans) AllowsSCEP(ctx context.Context, projectID string) (bool, error) {
	return projectPlanAllows(ctx, p.w, projectID, licensemodels.FeaturePkiScep)
}
