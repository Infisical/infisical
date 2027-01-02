package models

import (
	"strings"
	"time"

	"github.com/google/uuid"
)

// OrderLifetime is how long a new order and its authorizations stay usable.
const OrderLifetime = 24 * time.Hour

// StaleProcessingAfter is how long an order may sit in processing before it is reconciled.
const StaleProcessingAfter = time.Hour

// Order is an ACME order with the authorizations it needs, sorted by identifier value.
type Order struct {
	rec   OrderRecord
	auths []OrderAuthorization
}

type OrderRecord struct {
	ID            uuid.UUID
	AccountID     uuid.UUID
	CertificateID *uuid.UUID
	NotBefore     *time.Time
	NotAfter      *time.Time
	ExpiresAt     time.Time
	CSR           *string
	Error         *string
	Status        OrderStatus
	CreatedAt     time.Time
	UpdatedAt     time.Time
}

// OrderAuthorization is the part of an authorization an order shows.
type OrderAuthorization struct {
	ID              uuid.UUID
	IdentifierType  IdentifierType
	IdentifierValue string
	Wildcard        bool
	ExpiresAt       time.Time
}

// Identifier is the identifier as the client asked for it, with the wildcard prefix restored.
func (a OrderAuthorization) Identifier() Identifier {
	value := a.IdentifierValue
	if a.Wildcard {
		value = "*." + value
	}
	return Identifier{Type: a.IdentifierType, Value: value}
}

type NewOrderInput struct {
	AccountID                 uuid.UUID
	Identifiers               []Identifier
	NotBefore                 *time.Time
	NotAfter                  *time.Time
	SkipOwnershipVerification bool
	Now                       time.Time
}

// NewOrder builds an order with one authorization per identifier. Without ownership verification
// the order is ready and its authorizations valid; otherwise every authorization gets the challenges
// its identifier allows (http-01 for an IP, dns-01 for a wildcard, both for a plain name).
func NewOrder(in NewOrderInput, newToken func() (string, error)) (*Order, []*Authorization, error) {
	expires := in.Now.Add(OrderLifetime)
	status := OrderPending
	if in.SkipOwnershipVerification {
		status = OrderReady
	}
	order := &Order{rec: OrderRecord{
		ID: uuid.New(), AccountID: in.AccountID, NotBefore: in.NotBefore, NotAfter: in.NotAfter,
		ExpiresAt: expires, Status: status,
	}}
	auths := make([]*Authorization, 0, len(in.Identifiers))
	for _, id := range in.Identifiers {
		token, err := newToken()
		if err != nil {
			return nil, nil, err
		}
		wildcard := id.Type == IdentifierDNS && strings.HasPrefix(id.Value, "*.")
		auth := &Authorization{rec: AuthorizationRecord{
			ID: uuid.New(), AccountID: in.AccountID, Status: AuthPending, Token: token,
			IdentifierType: id.Type, IdentifierValue: strings.TrimPrefix(id.Value, "*."),
			Wildcard: wildcard, ExpiresAt: expires,
		}}
		if in.SkipOwnershipVerification {
			auth.rec.Status = AuthValid
		} else {
			for _, t := range challengeTypesFor(id.Type, wildcard) {
				auth.challenges = append(auth.challenges, Challenge{ID: uuid.New(), AuthID: auth.rec.ID, Type: t, Status: ChallengePending})
			}
		}
		auths = append(auths, auth)
		order.auths = append(order.auths, OrderAuthorization{
			ID: auth.rec.ID, IdentifierType: id.Type, IdentifierValue: auth.rec.IdentifierValue,
			Wildcard: wildcard, ExpiresAt: expires,
		})
	}
	return order, auths, nil
}

func challengeTypesFor(t IdentifierType, wildcard bool) []ChallengeType {
	switch {
	case t == IdentifierIP:
		return []ChallengeType{ChallengeHTTP01}
	case wildcard:
		return []ChallengeType{ChallengeDNS01}
	default:
		return []ChallengeType{ChallengeHTTP01, ChallengeDNS01}
	}
}

func RestoreOrder(rec OrderRecord, auths []OrderAuthorization) *Order {
	return &Order{rec: rec, auths: auths}
}

func (o *Order) Record() OrderRecord                  { return o.rec }
func (o *Order) ID() uuid.UUID                        { return o.rec.ID }
func (o *Order) Status() OrderStatus                  { return o.rec.Status }
func (o *Order) CertificateID() *uuid.UUID            { return o.rec.CertificateID }
func (o *Order) Authorizations() []OrderAuthorization { return o.auths }

// StaleProcessing reports an order stuck in processing past StaleProcessingAfter.
func (o *Order) StaleProcessing(now time.Time) bool {
	return o.rec.Status == OrderProcessing && now.Sub(o.rec.UpdatedAt) > StaleProcessingAfter
}

// RequireReadyForFinalize refuses to finalize an order that is not ready or has expired.
func (o *Order) RequireReadyForFinalize(now time.Time) error {
	if o.rec.Status != OrderReady {
		return OrderNotReady("ACME order is not ready")
	}
	if o.rec.ExpiresAt.Before(now) {
		return OrderNotReady("ACME order has expired")
	}
	return nil
}
