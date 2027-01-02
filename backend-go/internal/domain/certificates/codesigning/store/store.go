// Package store persists code signing signers and reads their signing operations.
package store

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
)

// OrderBy is the column a signer listing sorts by.
type OrderBy string

const (
	OrderByName                OrderBy = "name"
	OrderByCertificateNotAfter OrderBy = "certificateNotAfter"
	OrderByLastSignedAt        OrderBy = "lastSignedAt"
	OrderByCreatedAt           OrderBy = "createdAt"
)

// ListQuery filters and pages a project's signers. A nil SignerIDs lists every signer of the project.
type ListQuery struct {
	Offset     int
	Limit      int
	Search     string
	SignerIDs  []uuid.UUID
	OrderBy    OrderBy
	Descending bool
}

// OperationQuery filters and pages a signer's signing operations, newest first.
type OperationQuery struct {
	Offset int
	Limit  int
	Status *models.OperationStatus
}

// RequestQuery filters and pages a signer's signing approval requests, newest first. An empty AccessStatuses
// lists every request.
type RequestQuery struct {
	Offset         int
	Limit          int
	AccessStatuses []string
}

// Store reads and writes pki_signers and reads the signer's operations, requests and revocations.
// Lookups return (nil, nil) when the row does not exist.
type Store interface {
	MemberStore
	FindByID(ctx context.Context, id uuid.UUID) (*models.Signer, error)
	FindDetail(ctx context.Context, id uuid.UUID) (*models.Detail, error)
	List(ctx context.Context, projectID string, q *ListQuery) ([]models.ListItem, error)
	Count(ctx context.Context, projectID string, q *ListQuery) (int, error)
	LatestIssuanceRequest(ctx context.Context, signerID uuid.UUID) (*models.IssuanceRequest, error)
	UnsettledRevocation(ctx context.Context, signerID uuid.UUID) (*models.Revocation, error)
	// UpdateSettings writes the signer's name, description and renewal window.
	UpdateSettings(ctx context.Context, signer *models.Signer) (*models.Signer, error)
	// UpdateStatusUnlessRevoked writes the signer's status, and returns nil when the signer is revoked or being revoked.
	UpdateStatusUnlessRevoked(ctx context.Context, signer *models.Signer) (*models.Signer, error)
	ListOperations(ctx context.Context, signerID uuid.UUID, q *OperationQuery) ([]models.Operation, error)
	CountOperations(ctx context.Context, signerID uuid.UUID, status *models.OperationStatus) (int, error)
	FindOperation(ctx context.Context, id uuid.UUID) (*models.Operation, error)
	// FindCertificateMaterial reads a certificate's key location with its encrypted private key and body.
	FindCertificateMaterial(ctx context.Context, certificateID uuid.UUID) (*models.CertificateMaterial, error)
	// CountApprovalPolicySteps counts the steps of an approval policy; a policy with none approves nothing.
	CountApprovalPolicySteps(ctx context.Context, policyID uuid.UUID) (int, error)
	CreateOperation(ctx context.Context, op *models.Operation) error
	MarkSigned(ctx context.Context, signerID uuid.UUID, at time.Time) error
	// ActivityTrend counts the project's operations per period of the window; nil signerIDs counts every signer.
	ActivityTrend(ctx context.Context, projectID string, signerIDs []uuid.UUID, w models.ActivityWindow) (map[string]models.ActivityCount, error)
	// ActivityBySigner counts the project's settled operations per signer and period; nil signerIDs counts every signer.
	ActivityBySigner(ctx context.Context, projectID string, signerIDs []uuid.UUID, w models.ActivityWindow) ([]models.SignerPeriodActivity, error)
	// ListRequests lists the signer's signing approval requests with their grant usage and access status.
	ListRequests(ctx context.Context, projectID string, signerID uuid.UUID, q *RequestQuery) ([]models.SignerRequest, error)
	CountRequests(ctx context.Context, projectID string, signerID uuid.UUID, accessStatuses []string) (int, error)
	// SignerNames names the project's signers; nil signerIDs names every signer.
	SignerNames(ctx context.Context, projectID string, signerIDs []uuid.UUID) ([]models.SignerName, error)
}
