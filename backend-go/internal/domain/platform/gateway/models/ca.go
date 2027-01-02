package models

import (
	"time"

	"github.com/google/uuid"
)

// InstanceRelayCAID is frozen: the instance holds one row under this id, and the TypeScript backend reads it by this id.
const InstanceRelayCAID = "00000000-0000-0000-0000-000000000000"

// OrgGatewayCA is an org's gateway CA set: the root CA and the server and client CAs it signs, every field encrypted with the
// org's KMS data key. Created once per org, never changed.
// Services encrypt and decrypt; this only carries the ciphertext.
type OrgGatewayCA struct {
	ID                                       string    `db:"id"`
	OrgID                                    string    `db:"orgId"`
	EncryptedRootGatewayCAPrivateKey         []byte    `db:"encryptedRootGatewayCaPrivateKey"`
	EncryptedRootGatewayCACertificate        []byte    `db:"encryptedRootGatewayCaCertificate"`
	EncryptedGatewayServerCAPrivateKey       []byte    `db:"encryptedGatewayServerCaPrivateKey"`
	EncryptedGatewayServerCACertificate      []byte    `db:"encryptedGatewayServerCaCertificate"`
	EncryptedGatewayServerCACertificateChain []byte    `db:"encryptedGatewayServerCaCertificateChain"`
	EncryptedGatewayClientCAPrivateKey       []byte    `db:"encryptedGatewayClientCaPrivateKey"`
	EncryptedGatewayClientCACertificate      []byte    `db:"encryptedGatewayClientCaCertificate"`
	EncryptedGatewayClientCACertificateChain []byte    `db:"encryptedGatewayClientCaCertificateChain"`
	CreatedAt                                time.Time `db:"createdAt"`
	UpdatedAt                                time.Time `db:"updatedAt"`
}

// OrgRelayCA is an org's relay PKI and SSH CAs, encrypted with the org's KMS data key. Its PKI CAs chain to the instance's
// org relay CA. Created once per org, never changed.
// Services encrypt and decrypt; this only carries the ciphertext.
type OrgRelayCA struct {
	ID                                        string    `db:"id"`
	OrgID                                     string    `db:"orgId"`
	EncryptedRelayPKIClientCAPrivateKey       []byte    `db:"encryptedRelayPkiClientCaPrivateKey"`
	EncryptedRelayPKIClientCACertificate      []byte    `db:"encryptedRelayPkiClientCaCertificate"`
	EncryptedRelayPKIClientCACertificateChain []byte    `db:"encryptedRelayPkiClientCaCertificateChain"`
	EncryptedRelayPKIServerCAPrivateKey       []byte    `db:"encryptedRelayPkiServerCaPrivateKey"`
	EncryptedRelayPKIServerCACertificate      []byte    `db:"encryptedRelayPkiServerCaCertificate"`
	EncryptedRelayPKIServerCACertificateChain []byte    `db:"encryptedRelayPkiServerCaCertificateChain"`
	EncryptedRelaySSHClientCAPrivateKey       []byte    `db:"encryptedRelaySshClientCaPrivateKey"`
	EncryptedRelaySSHClientCAPublicKey        []byte    `db:"encryptedRelaySshClientCaPublicKey"`
	EncryptedRelaySSHServerCAPrivateKey       []byte    `db:"encryptedRelaySshServerCaPrivateKey"`
	EncryptedRelaySSHServerCAPublicKey        []byte    `db:"encryptedRelaySshServerCaPublicKey"`
	CreatedAt                                 time.Time `db:"createdAt"`
	UpdatedAt                                 time.Time `db:"updatedAt"`
}

// InstanceRelayCA is the instance's relay PKI and SSH CAs, encrypted with the root KMS key. Org relay CAs chain to its org relay CA.
// Services encrypt and decrypt; this only carries the ciphertext.
type InstanceRelayCA struct {
	ID                                                string    `db:"id"`
	EncryptedRootRelayPKICAPrivateKey                 []byte    `db:"encryptedRootRelayPkiCaPrivateKey"`
	EncryptedRootRelayPKICACertificate                []byte    `db:"encryptedRootRelayPkiCaCertificate"`
	EncryptedInstanceRelayPKICAPrivateKey             []byte    `db:"encryptedInstanceRelayPkiCaPrivateKey"`
	EncryptedInstanceRelayPKICACertificate            []byte    `db:"encryptedInstanceRelayPkiCaCertificate"`
	EncryptedInstanceRelayPKICACertificateChain       []byte    `db:"encryptedInstanceRelayPkiCaCertificateChain"`
	EncryptedInstanceRelayPKIClientCAPrivateKey       []byte    `db:"encryptedInstanceRelayPkiClientCaPrivateKey"`
	EncryptedInstanceRelayPKIClientCACertificate      []byte    `db:"encryptedInstanceRelayPkiClientCaCertificate"`
	EncryptedInstanceRelayPKIClientCACertificateChain []byte    `db:"encryptedInstanceRelayPkiClientCaCertificateChain"`
	EncryptedInstanceRelayPKIServerCAPrivateKey       []byte    `db:"encryptedInstanceRelayPkiServerCaPrivateKey"`
	EncryptedInstanceRelayPKIServerCACertificate      []byte    `db:"encryptedInstanceRelayPkiServerCaCertificate"`
	EncryptedInstanceRelayPKIServerCACertificateChain []byte    `db:"encryptedInstanceRelayPkiServerCaCertificateChain"`
	EncryptedOrgRelayPKICAPrivateKey                  []byte    `db:"encryptedOrgRelayPkiCaPrivateKey"`
	EncryptedOrgRelayPKICACertificate                 []byte    `db:"encryptedOrgRelayPkiCaCertificate"`
	EncryptedOrgRelayPKICACertificateChain            []byte    `db:"encryptedOrgRelayPkiCaCertificateChain"`
	EncryptedInstanceRelaySSHClientCAPrivateKey       []byte    `db:"encryptedInstanceRelaySshClientCaPrivateKey"`
	EncryptedInstanceRelaySSHClientCAPublicKey        []byte    `db:"encryptedInstanceRelaySshClientCaPublicKey"`
	EncryptedInstanceRelaySSHServerCAPrivateKey       []byte    `db:"encryptedInstanceRelaySshServerCaPrivateKey"`
	EncryptedInstanceRelaySSHServerCAPublicKey        []byte    `db:"encryptedInstanceRelaySshServerCaPublicKey"`
	CreatedAt                                         time.Time `db:"createdAt"`
	UpdatedAt                                         time.Time `db:"updatedAt"`
}

// NewCAID returns the id of a new org CA row.
func NewCAID() string { return uuid.NewString() }
