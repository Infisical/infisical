package service

import (
	"context"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/acme/store"
	"github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Deps lists everything the ACME service needs. Profiles, application bindings, certificate
// requests and certificates belong to other PKI domains and are read through the small interfaces below.
type Deps struct {
	Store        store.Store
	Tx           pgtx.Runner[Stores]
	Profiles     Profiles
	Nonces       Nonces
	Audit        Auditor
	EABSecrets   EABSecrets
	Requests     CertificateRequests
	Certificates Certificates
	Queue        ChallengeQueue
	// HTTPClient fetches HTTP-01 challenge responses; it must refuse internal addresses.
	HTTPClient *http.Client
	Resolver   TXTResolver
	Config     Config
	Now        func() time.Time
}

// Stores are the stores a transaction binds.
type Stores struct {
	ACME store.Store
}

type Config struct {
	SiteURL string
	// AllowLocalhost lets an order name "localhost" (TS isDevelopmentMode).
	AllowLocalhost bool
	// HTTP01HostOverrides redirects HTTP-01 validation of a host (ACME development mode only).
	HTTP01HostOverrides map[string]string
}

// Profile is the part of a certificate profile ACME reads.
type Profile struct {
	ID             uuid.UUID
	ProjectID      string
	CaID           *uuid.UUID
	EnrollmentType string
	AcmeConfig     *EnrollmentConfig
}

const enrollmentTypeACME = "acme"

// EnrollmentConfig is a pki_acme_enrollment_configs row.
type EnrollmentConfig struct {
	ID                           uuid.UUID
	EncryptedEABSecret           []byte
	SkipDNSOwnershipVerification bool
	SkipEABBinding               bool
}

// ApplicationBinding is a PKI application's link to a profile (pki_application_profiles).
type ApplicationBinding struct {
	ID         uuid.UUID
	AcmeConfig *EnrollmentConfig
}

type Profiles interface {
	FindProfile(ctx context.Context, profileID uuid.UUID) (*Profile, error)
	// FindApplicationBinding reads the primary, so enrollment an admin just disabled is refused at once.
	FindApplicationBinding(ctx context.Context, applicationID, profileID uuid.UUID) (*ApplicationBinding, error)
	FindApplicationIDByBinding(ctx context.Context, bindingID uuid.UUID) (*uuid.UUID, error)
}

// Nonces is the key store holding replay nonces.
type Nonces interface {
	SetItemWithExpiry(ctx context.Context, key string, expiry time.Duration, value string) error
	DeleteItem(ctx context.Context, key string) (int64, error)
}

type Auditor interface {
	Record(ctx context.Context, in AuditEntry) error
}

type AuditEntry struct {
	ProjectID string
	Actor     auditlog.Actor
	Event     auditlog.Event
	Client    RequestInfo
}

// RequestInfo is the caller's address and agent, recorded in audit logs.
type RequestInfo struct {
	IPAddress string
	UserAgent string
}

// EABSecrets decrypts a profile's external account binding HMAC key with the project's certificate KMS key.
type EABSecrets interface {
	DecryptEABSecret(ctx context.Context, projectID string, ciphertext []byte) ([]byte, error)
}

// CertificateRequestStatus is the certificate_requests.status an order's issuance is in.
type CertificateRequestStatus string

const (
	RequestPending           CertificateRequestStatus = "pending"
	RequestPendingApproval   CertificateRequestStatus = "pending_approval"
	RequestPendingValidation CertificateRequestStatus = "pending_validation"
	RequestIssued            CertificateRequestStatus = "issued"
	RequestFailed            CertificateRequestStatus = "failed"
)

type CertificateRequest struct {
	ID            uuid.UUID
	CreatedAt     time.Time
	Status        CertificateRequestStatus
	CertificateID *uuid.UUID
}

// CertificateRequests reads the request an order's finalization created.
type CertificateRequests interface {
	FindForOrder(ctx context.Context, orderID uuid.UUID, orderCreatedAt time.Time) (*CertificateRequest, error)
	// FailPending moves a pending request to failed and reports whether it was still pending.
	FailPending(ctx context.Context, request CertificateRequest, message string) (bool, error)
}

// IssuedCertificate is an issued certificate's decrypted material.
type IssuedCertificate struct {
	LeafPEM    string
	ChainPEM   string
	CommonName string
	Serial     string
}

type Certificates interface {
	// FindIssued returns nil when the certificate no longer exists, and an error when it was deleted.
	FindIssued(ctx context.Context, projectID string, certificateID uuid.UUID) (*IssuedCertificate, error)
}

type ChallengeQueue interface {
	EnqueueChallengeValidation(ctx context.Context, challengeID uuid.UUID) error
}

type TXTResolver interface {
	LookupTXT(ctx context.Context, name string) ([]string, error)
}

