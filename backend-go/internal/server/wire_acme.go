package server

import (
	"context"
	"crypto/x509"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"net"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	acmehandler "github.com/infisical/api/internal/domain/certificates/acme/handler"
	acmeservice "github.com/infisical/api/internal/domain/certificates/acme/service"
	acmestore "github.com/infisical/api/internal/domain/certificates/acme/store"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
)

const acmeChallengeTimeout = 10 * time.Second

func init() {
	var handler *acmehandler.Handler
	var svc *acmeservice.Service
	RegisterDomain(Domain{
		Name: "certificates/acme",
		Build: func(ctx context.Context, w *Wiring) error {
			cfg := w.Infra.Config
			svc = acmeservice.New(ctx, w.Logger, &acmeservice.Deps{
				Store: acmestore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) acmeservice.Stores {
					return acmeservice.Stores{ACME: acmestore.NewPostgres(c)}
				}),
				Profiles:     acmeProfiles{db: w.Infra.DB},
				Nonces:       w.Infra.KeyStore,
				Audit:        acmeAudit{w: w},
				EABSecrets:   acmeEABSecrets{w: w},
				Requests:     acmeCertificateRequests{db: w.Infra.DB},
				Certificates: acmeCertificates{w: w},
				Queue:        acmeChallengeQueue{w: w},
				HTTPClient:   URLEgressPolicy(cfg, false).HTTPClient(acmeChallengeTimeout),
				Resolver:     acmeResolver(cfg.ParsedACMEDNSResolverServers, cfg.ACMEDNSResolveResolverServersHostEnabled),
				Config: acmeservice.Config{
					SiteURL:             cfg.SiteURL,
					AllowLocalhost:      cfg.IsDevelopmentMode,
					HTTP01HostOverrides: acmeHostOverrides(cfg.IsAcmeDevelopmentMode, cfg.ParsedACMEDevelopmentHTTP01ChallengeHostOverrides),
				},
			})
			handler = acmehandler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/cert-manager/acme", handler.Register)
		},
		Start: func(_ context.Context, w *Wiring) error {
			return Resolve[queue.Queue](w, ProvidedQueue).StartWorker(queue.QueuePkiAcmeChallengeValidation,
				func(ctx context.Context, job *queue.Job) error {
					var input acmeChallengeJob
					if err := job.Decode(&input); err != nil {
						return err
					}
					retryCount := job.AttemptsMade + 1
					if err := svc.ValidateChallenge(ctx, input.ChallengeID, retryCount); err != nil {
						w.Logger.ErrorContext(ctx, "Failed to validate ACME challenge",
							"challengeId", input.ChallengeID, "retryCount", retryCount, "err", err)
						return err
					}
					return nil
				}, queue.WorkerOptions{})
		},
	})
}

func acmeHostOverrides(developmentMode bool, overrides map[string]string) map[string]string {
	if !developmentMode {
		return nil
	}
	return overrides
}

type acmeChallengeJob struct {
	ChallengeID uuid.UUID `json:"challengeId"`
}

type acmeChallengeQueue struct{ w *Wiring }

func (q acmeChallengeQueue) EnqueueChallengeValidation(ctx context.Context, challengeID uuid.UUID) error {
	return Resolve[queue.Queue](q.w, ProvidedQueue).Enqueue(ctx, queue.QueuePkiAcmeChallengeValidation, queue.JobPkiAcmeChallengeValidation,
		acmeChallengeJob{ChallengeID: challengeID}, queue.JobOptions{
			// The misspelled prefix is the TS job ID; keeping it dedupes against jobs queued by Node pods.
			JobID:    "pki-acme-challenege-" + challengeID.String(),
			Attempts: acmeservice.ChallengeAttempts,
			Backoff:  &queue.Backoff{Type: queue.BackoffExponential, Delay: 30 * time.Second},
		})
}

// acmeResolver looks up TXT records through ACME_DNS_RESOLVER_SERVERS when set, else the system resolver.
func acmeResolver(servers []string, resolveServerHosts bool) *net.Resolver {
	if len(servers) == 0 {
		return net.DefaultResolver
	}
	var next int
	return &net.Resolver{
		PreferGo: true,
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			server := servers[next%len(servers)]
			next++
			if resolveServerHosts && net.ParseIP(server) == nil {
				ips, err := net.DefaultResolver.LookupIP(ctx, "ip4", server)
				if err != nil {
					return nil, err
				}
				if len(ips) > 0 {
					server = ips[0].String()
				}
			}
			var d net.Dialer
			return d.DialContext(ctx, network, net.JoinHostPort(server, "53"))
		},
	}
}

// TODO(port): pki-core — reads certificate profiles and application bindings directly until that unit exposes a service.
type acmeProfiles struct{ db pg.DB }

const acmeConfigColumns = `c.id, c."encryptedEabSecret", c."skipDnsOwnershipVerification", c."skipEabBinding"`

func scanEnrollmentConfig(id *uuid.UUID, secret []byte, skipDNS, skipEAB *bool) *acmeservice.EnrollmentConfig {
	if id == nil {
		return nil
	}
	return &acmeservice.EnrollmentConfig{ID: *id, EncryptedEABSecret: secret, SkipDNSOwnershipVerification: skipDNS != nil && *skipDNS, SkipEABBinding: skipEAB != nil && *skipEAB}
}

func (p acmeProfiles) FindProfile(ctx context.Context, profileID uuid.UUID) (*acmeservice.Profile, error) {
	var profile acmeservice.Profile
	var enrollmentType *string
	var configID *uuid.UUID
	var secret []byte
	var skipDNS, skipEAB *bool
	// Primary: an enrollment setting an admin just changed applies to the next request.
	err := p.db.Primary().QueryRow(ctx, `
		SELECT p.id, p."projectId", p."caId", p."enrollmentType", `+acmeConfigColumns+`
		FROM pki_certificate_profiles p
		LEFT JOIN pki_acme_enrollment_configs c ON c.id = p."acmeConfigId"
		WHERE p.id = @id`, pgx.NamedArgs{"id": profileID}).
		Scan(&profile.ID, &profile.ProjectID, &profile.CaID, &enrollmentType, &configID, &secret, &skipDNS, &skipEAB)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find certificate profile").WithErrf("acmeProfiles.FindProfile(id=%s): %w", profileID, err)
	}
	if enrollmentType != nil {
		profile.EnrollmentType = *enrollmentType
	}
	profile.AcmeConfig = scanEnrollmentConfig(configID, secret, skipDNS, skipEAB)
	return &profile, nil
}

func (p acmeProfiles) FindApplicationBinding(ctx context.Context, applicationID, profileID uuid.UUID) (*acmeservice.ApplicationBinding, error) {
	var binding acmeservice.ApplicationBinding
	var configID *uuid.UUID
	var secret []byte
	var skipDNS, skipEAB *bool
	err := p.db.Primary().QueryRow(ctx, `
		SELECT ap.id, `+acmeConfigColumns+`
		FROM pki_application_profiles ap
		LEFT JOIN pki_acme_enrollment_configs c ON c.id = ap."acmeConfigId"
		WHERE ap."applicationId" = @applicationId AND ap."profileId" = @profileId`,
		pgx.NamedArgs{"applicationId": applicationID, "profileId": profileID}).
		Scan(&binding.ID, &configID, &secret, &skipDNS, &skipEAB)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find application profile").WithErrf("acmeProfiles.FindApplicationBinding(app=%s, profile=%s): %w", applicationID, profileID, err)
	}
	binding.AcmeConfig = scanEnrollmentConfig(configID, secret, skipDNS, skipEAB)
	return &binding, nil
}

func (p acmeProfiles) FindApplicationIDByBinding(ctx context.Context, bindingID uuid.UUID) (*uuid.UUID, error) {
	var applicationID uuid.UUID
	err := p.db.Replica().QueryRow(ctx, `SELECT "applicationId" FROM pki_application_profiles WHERE id = @id`, pgx.NamedArgs{"id": bindingID}).Scan(&applicationID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find application profile").WithErrf("acmeProfiles.FindApplicationIDByBinding(id=%s): %w", bindingID, err)
	}
	return &applicationID, nil
}

type acmeAudit struct{ w *Wiring }

func (a acmeAudit) Record(ctx context.Context, in acmeservice.AuditEntry) error {
	var orgID uuid.UUID
	err := a.w.Infra.DB.Replica().QueryRow(ctx, `SELECT "orgId" FROM projects WHERE id = @id`, pgx.NamedArgs{"id": in.ProjectID}).Scan(&orgID)
	if err != nil {
		return errutil.DatabaseErr("Failed to find project").WithErrf("acmeAudit.Record(project=%s): %w", in.ProjectID, err)
	}
	actor := in.Actor
	return a.w.Services.Platform.AuditLog.RecordOrFail(ctx, &auth.Identity{OrgID: orgID}, &auditlog.RecordInput{
		Event: in.Event, ProjectID: in.ProjectID, Actor: &actor, IPAddress: in.Client.IPAddress, UserAgent: in.Client.UserAgent,
	})
}

type acmeEABSecrets struct{ w *Wiring }

func (s acmeEABSecrets) DecryptEABSecret(ctx context.Context, projectID string, ciphertext []byte) ([]byte, error) {
	return decryptProjectCertificateBlob(ctx, s.w, projectID, ciphertext)
}

func decryptProjectCertificateBlob(ctx context.Context, w *Wiring, projectID string, ciphertext []byte) ([]byte, error) {
	keyID, err := Resolve[*kmsservice.DataKeys](w, KmsCoreDataKeys).ProjectCertificateKmsKeyID(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return Resolve[*kmsservice.KmsKeys](w, KmsCoreKeys).Decrypt(ctx, keyID, ciphertext)
}

// TODO(port): certificates-core — certificate requests are read and failed directly until that unit exposes a service.
type acmeCertificateRequests struct{ db pg.DB }

// acmeRequestClockSkew bounds how long before its order a linked request may have been created, as the TS DAL does.
const acmeRequestClockSkew = 7 * 24 * time.Hour

func (r acmeCertificateRequests) FindForOrder(ctx context.Context, orderID uuid.UUID, orderCreatedAt time.Time) (*acmeservice.CertificateRequest, error) {
	var req acmeservice.CertificateRequest
	var status string
	// Primary: the request guards the order's transition out of processing.
	err := r.db.Primary().QueryRow(ctx, `
		SELECT id, "createdAt", status, "certificateId" FROM certificate_requests
		WHERE "acmeOrderId" = @orderId AND "createdAt" >= @since
		ORDER BY "createdAt" DESC LIMIT 1`,
		pgx.NamedArgs{"orderId": orderID, "since": orderCreatedAt.Add(-acmeRequestClockSkew)}).
		Scan(&req.ID, &req.CreatedAt, &status, &req.CertificateID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find certificate request").WithErrf("acmeCertificateRequests.FindForOrder(order=%s): %w", orderID, err)
	}
	req.Status = acmeservice.CertificateRequestStatus(status)
	return &req, nil
}

func (r acmeCertificateRequests) FailPending(ctx context.Context, request acmeservice.CertificateRequest, message string) (bool, error) {
	tag, err := r.db.Primary().Exec(ctx, `
		UPDATE certificate_requests
		SET status = 'failed', "errorMessage" = @message, "pendingMessage" = NULL, "encryptedPrivateKey" = NULL, "updatedAt" = NOW()
		WHERE id = @id AND status IN ('pending', 'pending_validation')`,
		pgx.NamedArgs{"id": request.ID, "message": message})
	if err != nil {
		return false, errutil.DatabaseErr("Transition certificate request from pending status").WithErrf("acmeCertificateRequests.FailPending(id=%s): %w", request.ID, err)
	}
	return tag.RowsAffected() == 1, nil
}

// TODO(port): certificates-core — certificate material is read and decrypted directly until that unit exposes a service.
type acmeCertificates struct{ w *Wiring }

func (c acmeCertificates) FindIssued(ctx context.Context, projectID string, certificateID uuid.UUID) (*acmeservice.IssuedCertificate, error) {
	var friendlyName, commonName, serial *string
	var deletedAt *time.Time
	var encryptedCert, encryptedChain []byte
	err := c.w.Infra.DB.Replica().QueryRow(ctx, `
		SELECT c."friendlyName", c."commonName", c."serialNumber", c."deletedAt", b."encryptedCertificate", b."encryptedCertificateChain"
		FROM certificates c JOIN certificate_bodies b ON b."certId" = c.id
		WHERE c.id = @id`, pgx.NamedArgs{"id": certificateID}).
		Scan(&friendlyName, &commonName, &serial, &deletedAt, &encryptedCert, &encryptedChain)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find certificate").WithErrf("acmeCertificates.FindIssued(id=%s): %w", certificateID, err)
	}
	if deletedAt != nil {
		return nil, errutil.BadRequest("Certificate '%s' was deleted on %s. Its certificate and private key are no longer available.",
			firstNonEmpty(friendlyName, commonName, serial), deletedAt.UTC().Format("2006-01-02T15:04:05.000Z"))
	}
	leafDER, err := decryptProjectCertificateBlob(ctx, c.w, projectID, encryptedCert)
	if err != nil {
		return nil, err
	}
	chain, err := decryptProjectCertificateBlob(ctx, c.w, projectID, encryptedChain)
	if err != nil {
		return nil, err
	}
	if block, _ := pem.Decode(leafDER); block != nil {
		leafDER = block.Bytes
	}
	leaf, err := x509.ParseCertificate(leafDER)
	if err != nil {
		return nil, errutil.InternalServer("Failed to parse certificate").WithErrf("acmeCertificates.FindIssued(id=%s): %w", certificateID, err)
	}
	return &acmeservice.IssuedCertificate{
		LeafPEM:    string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: leaf.Raw})),
		ChainPEM:   string(chain),
		CommonName: leaf.Subject.CommonName,
		Serial:     hex.EncodeToString(leaf.SerialNumber.Bytes()),
	}, nil
}

func firstNonEmpty(values ...*string) string {
	for _, v := range values {
		if v != nil && strings.TrimSpace(*v) != "" {
			return *v
		}
	}
	return ""
}
