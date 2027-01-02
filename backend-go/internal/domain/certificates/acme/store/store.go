// Package store persists ACME accounts, orders, authorizations and challenges.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/acme/models"
)

// Store is the persistence contract; every implementation passes acmetest.RunStoreContract.
// Lookups return (nil, nil) when nothing matches.
type Store interface {
	CreateAccount(ctx context.Context, account *models.Account) (*models.Account, error)
	FindAccount(ctx context.Context, profileID, accountID uuid.UUID) (*models.Account, error)
	// FindAccountByKey matches the application profile exactly: nil only finds accounts created
	// without an application.
	FindAccountByKey(ctx context.Context, profileID uuid.UUID, alg, thumbprint string, applicationProfileID *uuid.UUID) (*models.Account, error)

	// CreateOrder writes the order, its authorizations, their challenges and the order links.
	CreateOrder(ctx context.Context, order *models.Order, auths []*models.Authorization) error
	// FindOrder returns the account's order with its authorizations sorted by identifier value.
	FindOrder(ctx context.Context, accountID, orderID uuid.UUID) (*models.Order, error)
	// LockOrder takes a row lock on the order; call it inside a transaction.
	LockOrder(ctx context.Context, orderID uuid.UUID) (*models.Order, error)
	// ListOrderIDs returns the account's orders, newest first.
	ListOrderIDs(ctx context.Context, accountID uuid.UUID) ([]uuid.UUID, error)
	UpdateOrderStatus(ctx context.Context, orderID uuid.UUID, change OrderStatusChange) error

	FindAuthorization(ctx context.Context, accountID, authID uuid.UUID) (*models.Authorization, error)
	FindChallenge(ctx context.Context, accountID, authID, challengeID uuid.UUID) (*models.Challenge, error)
	// FindChallengeTarget locks the challenge's authorization; call it inside a transaction to hold the lock.
	FindChallengeTarget(ctx context.Context, challengeID uuid.UUID) (*models.ChallengeTarget, error)
	SetChallengeStatus(ctx context.Context, challengeID uuid.UUID, status models.ChallengeStatus) error
	// MarkChallengeValid validates the challenge, its pending authorization, and every pending order
	// whose authorizations are now all valid (ready).
	MarkChallengeValid(ctx context.Context, challengeID uuid.UUID) error
	// MarkChallengeInvalid invalidates the challenge, its pending authorization and the pending orders using it.
	MarkChallengeInvalid(ctx context.Context, challengeID uuid.UUID) error
}

// OrderStatusChange is a status move; CertificateID and Error are written only when set.
type OrderStatusChange struct {
	Status        models.OrderStatus
	CertificateID *uuid.UUID
	Error         *string
}
