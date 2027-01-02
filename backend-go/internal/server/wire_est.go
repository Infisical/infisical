package server

import (
	"context"
	"encoding/pem"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	esthandler "github.com/infisical/api/internal/domain/certificates/est/handler"
	estservice "github.com/infisical/api/internal/domain/certificates/est/service"
	eststore "github.com/infisical/api/internal/domain/certificates/est/store"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *esthandler.Handler
	RegisterDomain(Domain{
		Name: "certificates/est",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := estservice.New(ctx, w.Logger, &estservice.Deps{
				Store:        eststore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				CAs:          estCAs{w},
				Plans:        estPlans{w},
				Certificates: estCertificates{w},
				Chains:       estChains{w},
				Signer:       estSigner{},
			})
			handler = esthandler.New(svc, w.Infra.Config.SSLClientCertificateHeaderKey)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/.well-known/est", handler.Register)
		},
	})
}

// pkiCACertificate is one version of an internal CA's certificate, decrypted.
type pkiCACertificate struct {
	ProjectID   string
	Certificate []byte
	ChainPEM    string
}

// TODO(port): ca-internal — internal CA certificates are read and decrypted directly until that unit exposes a service.
func loadInternalCACertificates(ctx context.Context, w *Wiring, caID uuid.UUID, activeOnly bool) ([]pkiCACertificate, error) {
	rows, err := w.Infra.DB.Replica().Query(ctx, `
		SELECT ca."projectId", cc."encryptedCertificate", cc."encryptedCertificateChain"
		FROM certificate_authorities ca
		JOIN internal_certificate_authorities ica ON ica."caId" = ca.id
		JOIN certificate_authority_certs cc ON cc."caId" = ca.id
		WHERE ca.id = @caId AND (NOT @activeOnly OR cc.id = ica."activeCaCertId")
		ORDER BY cc.version ASC`, pgx.NamedArgs{"caId": caID, "activeOnly": activeOnly})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find CA certificates").WithErrf("loadInternalCACertificates(caId=%s): %w", caID, err)
	}
	type encrypted struct {
		projectID   string
		cert, chain []byte
	}
	var found []encrypted
	for rows.Next() {
		var e encrypted
		if err := rows.Scan(&e.projectID, &e.cert, &e.chain); err != nil {
			rows.Close()
			return nil, errutil.DatabaseErr("Failed to find CA certificates").WithErrf("loadInternalCACertificates(caId=%s): %w", caID, err)
		}
		found = append(found, e)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to find CA certificates").WithErrf("loadInternalCACertificates(caId=%s): %w", caID, err)
	}
	certs := make([]pkiCACertificate, 0, len(found))
	for _, e := range found {
		certDER, err := decryptProjectCertificateBlob(ctx, w, e.projectID, e.cert)
		if err != nil {
			return nil, err
		}
		if block, _ := pem.Decode(certDER); block != nil {
			certDER = block.Bytes
		}
		chain, err := decryptProjectCertificateBlob(ctx, w, e.projectID, e.chain)
		if err != nil {
			return nil, err
		}
		certs = append(certs, pkiCACertificate{ProjectID: e.projectID, Certificate: certDER, ChainPEM: string(chain)})
	}
	return certs, nil
}

// TODO(port): projects — the project's organization is read directly until that unit exposes a service.
func projectPlanAllows(ctx context.Context, w *Wiring, projectID string, feature licensemodels.PlanFeature) (bool, error) {
	var orgID uuid.UUID
	err := w.Infra.DB.Replica().QueryRow(ctx, `SELECT "orgId" FROM projects WHERE id = @id`, pgx.NamedArgs{"id": projectID}).Scan(&orgID)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, errutil.NotFound("Project not found")
	}
	if err != nil {
		return false, errutil.DatabaseErr("Failed to find project").WithErrf("projectPlanAllows(projectId=%s): %w", projectID, err)
	}
	return Resolve[*licenseservice.Service](w, licenseServiceName).GetPlan(ctx, orgID.String()).Has(feature), nil
}

type estCAs struct{ w *Wiring }

func (c estCAs) ActiveCertificate(ctx context.Context, caID uuid.UUID) (*estservice.CA, error) {
	certs, err := loadInternalCACertificates(ctx, c.w, caID, true)
	if err != nil || len(certs) == 0 {
		return nil, err
	}
	return &estservice.CA{ProjectID: certs[0].ProjectID, Certificate: certs[0].Certificate, ChainPEM: certs[0].ChainPEM}, nil
}

func (c estCAs) Certificates(ctx context.Context, caID uuid.UUID) ([]estservice.CA, error) {
	certs, err := loadInternalCACertificates(ctx, c.w, caID, false)
	if err != nil {
		return nil, err
	}
	out := make([]estservice.CA, 0, len(certs))
	for _, cert := range certs {
		out = append(out, estservice.CA{ProjectID: cert.ProjectID, Certificate: cert.Certificate, ChainPEM: cert.ChainPEM})
	}
	return out, nil
}

type estPlans struct{ w *Wiring }

func (p estPlans) AllowsEST(ctx context.Context, projectID string) (bool, error) {
	return projectPlanAllows(ctx, p.w, projectID, licensemodels.FeaturePkiEst)
}

type estChains struct{ w *Wiring }

func (c estChains) DecryptCAChain(ctx context.Context, projectID string, ciphertext []byte) (string, error) {
	if len(ciphertext) == 0 {
		return "", nil
	}
	plain, err := decryptProjectCertificateBlob(ctx, c.w, projectID, ciphertext)
	return string(plain), err
}

// TODO(port): certificates-core — issued certificates are read directly until that unit exposes a service.
type estCertificates struct{ w *Wiring }

func (c estCertificates) FindBySerial(ctx context.Context, caID uuid.UUID, serials []string) ([]estservice.StoredCertificate, error) {
	// The primary, so a certificate revoked a moment ago cannot slip through replica lag.
	rows, err := c.w.Infra.DB.Primary().Query(ctx, `
		SELECT id, "profileId", "applicationId", status, "deletedAt"
		FROM certificates WHERE "caId" = @caId AND "serialNumber" = ANY(@serials)
		ORDER BY "deletedAt" DESC NULLS FIRST`, pgx.NamedArgs{"caId": caID, "serials": serials})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find certificate").WithErrf("estCertificates.FindBySerial(caId=%s): %w", caID, err)
	}
	defer rows.Close()
	var out []estservice.StoredCertificate
	for rows.Next() {
		var rec estservice.StoredCertificate
		var status string
		var deletedAt *time.Time
		if err := rows.Scan(&rec.ID, &rec.ProfileID, &rec.ApplicationID, &status, &deletedAt); err != nil {
			return nil, errutil.DatabaseErr("Failed to find certificate").WithErrf("estCertificates.FindBySerial(caId=%s): %w", caID, err)
		}
		rec.Revoked = status == "revoked"
		rec.Deleted = deletedAt != nil
		out = append(out, rec)
	}
	return out, rows.Err()
}

// TODO(port): certificates-core — issuance through the profile's or template's CA (signCertificateFromProfile,
// signCertFromCa), the approval hold and the EST failure audit record.
type estSigner struct{}

func (estSigner) Sign(context.Context, estservice.SignInput) ([]byte, error) {
	return nil, errutil.NotImplemented("EST enrollment is not available yet")
}
