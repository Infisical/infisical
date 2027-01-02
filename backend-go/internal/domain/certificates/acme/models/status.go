// Package models holds the ACME server's resources (RFC 8555): accounts, orders, authorizations
// and challenges, and the problem documents the protocol answers with.
// Spec: backend/src/ee/services/pki-acme.
package models

type IdentifierType string

const (
	IdentifierDNS IdentifierType = "dns"
	IdentifierIP  IdentifierType = "ip"
)

type OrderStatus string

const (
	OrderPending    OrderStatus = "pending"
	OrderReady      OrderStatus = "ready"
	OrderProcessing OrderStatus = "processing"
	OrderValid      OrderStatus = "valid"
	OrderInvalid    OrderStatus = "invalid"
)

type AuthStatus string

const (
	AuthPending     AuthStatus = "pending"
	AuthValid       AuthStatus = "valid"
	AuthInvalid     AuthStatus = "invalid"
	AuthDeactivated AuthStatus = "deactivated"
	AuthExpired     AuthStatus = "expired"
	AuthRevoked     AuthStatus = "revoked"
)

type ChallengeStatus string

const (
	ChallengePending    ChallengeStatus = "pending"
	ChallengeProcessing ChallengeStatus = "processing"
	ChallengeValid      ChallengeStatus = "valid"
	ChallengeInvalid    ChallengeStatus = "invalid"
)

type ChallengeType string

const (
	ChallengeHTTP01    ChallengeType = "http-01"
	ChallengeDNS01     ChallengeType = "dns-01"
	ChallengeTLSALPN01 ChallengeType = "tls-alpn-01"
)

// Validatable reports whether Infisical can validate a challenge of this type.
func (t ChallengeType) Validatable() bool {
	switch t {
	case ChallengeHTTP01, ChallengeDNS01:
		return true
	case ChallengeTLSALPN01:
		return false
	default:
		return false
	}
}
