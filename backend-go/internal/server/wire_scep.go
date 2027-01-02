package server

import (
	"context"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	estmodels "github.com/infisical/api/internal/domain/certificates/est/models"
	scephandler "github.com/infisical/api/internal/domain/certificates/scep/handler"
	scepmodels "github.com/infisical/api/internal/domain/certificates/scep/models"
	scepservice "github.com/infisical/api/internal/domain/certificates/scep/service"
	scepstore "github.com/infisical/api/internal/domain/certificates/scep/store"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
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

				RAKeys:   scepRAKeys{w},
				Signers:  scepSigners{w},
				Requests: scepCertificateRequests{w},
				Issuer:   scepIssuer{},
				Audit:    scepAudit{w},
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

type scepRAKeys struct{ w *Wiring }

func (k scepRAKeys) DecryptRAKey(ctx context.Context, projectID string, encrypted []byte) ([]byte, error) {
	return decryptProjectCertificateBlob(ctx, k.w, projectID, encrypted)
}

// TODO(port): ca-internal — CA certificates and issued certificates are read directly until that unit exposes a service.
type scepSigners struct{ w *Wiring }

func (s scepSigners) IssuedByCA(ctx context.Context, caID uuid.UUID, signer *x509.Certificate) (bool, error) {
	if signer == nil || time.Now().After(signer.NotAfter) {
		return false, nil
	}
	caCerts, err := loadInternalCACertificates(ctx, s.w, caID, false)
	if err != nil {
		return false, err
	}
	chained := false
	for _, c := range caCerts {
		caCert, err := x509.ParseCertificate(c.Certificate)
		if err == nil && signer.CheckSignatureFrom(caCert) == nil {
			chained = true
			break
		}
	}
	if !chained {
		return false, nil
	}
	var revoked bool
	err = s.w.Infra.DB.Replica().QueryRow(ctx, `
		SELECT EXISTS (SELECT 1 FROM certificates WHERE "caId" = @caId AND status = 'revoked' AND "serialNumber" = ANY(@serials))`,
		pgx.NamedArgs{"caId": caID, "serials": estmodels.SerialSpellings(signer.SerialNumber)}).Scan(&revoked)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to find certificate").WithErrf("scepSigners.IssuedByCA(ca=%s): %w", caID, err)
	}
	return !revoked, nil
}

// TODO(port): certificates-core — certificate requests and bodies are read directly until that unit exposes a service.
type scepCertificateRequests struct{ w *Wiring }

func (r scepCertificateRequests) FindRequest(ctx context.Context, projectID string, requestID uuid.UUID) (*scepservice.CertificateRequest, error) {
	var status string
	var encrypted []byte
	err := r.w.Infra.DB.Replica().QueryRow(ctx, `
		SELECT cr.status, cb."encryptedCertificate"
		FROM certificate_requests cr LEFT JOIN certificate_bodies cb ON cb."certId" = cr."certificateId"
		WHERE cr.id = @id AND cr."projectId" = @projectId LIMIT 1`,
		pgx.NamedArgs{"id": requestID, "projectId": projectID}).Scan(&status, &encrypted)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find certificate request").WithErrf("scepCertificateRequests.FindRequest(id=%s): %w", requestID, err)
	}
	request := &scepservice.CertificateRequest{Status: scepmodels.RequestStatus(status)}
	if len(encrypted) == 0 {
		return request, nil
	}
	plain, err := decryptProjectCertificateBlob(ctx, r.w, projectID, encrypted)
	if err != nil {
		return nil, err
	}
	if block, _ := pem.Decode(plain); block != nil {
		plain = block.Bytes
	}
	request.Certificate = plain
	return request, nil
}

// TODO(port): certificates-core — issuance through the profile's CA (signCertificateFromProfile), approval holds and
// the SCEP transaction row need that unit's service.
type scepIssuer struct{}

func (scepIssuer) Issue(context.Context, scepservice.Issuance) ([]byte, error) {
	return nil, errutil.NotImplemented("SCEP certificate issuance is not available yet")
}

// TODO(port): projects — the project's organization is read directly until that unit exposes a service.
type scepAudit struct{ w *Wiring }

func (a scepAudit) EnrollmentFailed(ctx context.Context, e scepservice.EnrollmentEvent) {
	var orgID uuid.UUID
	if err := a.w.Infra.DB.Replica().QueryRow(ctx, `SELECT "orgId" FROM projects WHERE id = @id`, pgx.NamedArgs{"id": e.ProjectID}).Scan(&orgID); err != nil {
		a.w.Logger.WarnContext(ctx, "SCEP enrollment audit log dropped", "projectId", e.ProjectID, "error", err)
		return
	}
	_ = a.w.Services.Platform.AuditLog.RecordResolved(ctx, &auditlog.ResolvedInput{ //nolint:errcheck // a lost audit entry must not fail the request
		OrgID: orgID.String(), ProjectID: e.ProjectID,
		Actor: auditlog.Actor{Type: auditlog.ActorTypeScepAccount, Metadata: map[string]string{"profileId": e.ProfileID.String()}},
		Event: auditlog.Event{Type: auditlog.EventTypeScepEnrollment, Metadata: map[string]any{
			"profileId": e.ProfileID, "profileSlug": e.ProfileSlug, "transactionId": e.TransactionID,
			"csrSubject": e.CSRSubject, "challengeType": e.ChallengeType, "clientIp": e.ClientIP,
			"status": "failure", "failReason": e.FailReason,
		}},
		IPAddress: e.ClientIP,
	})
}
