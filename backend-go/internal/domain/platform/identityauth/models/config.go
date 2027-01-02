// Package models holds the config of every machine identity auth method that verifies an external
// credential (AWS, GCP, Azure, Kubernetes, OIDC, JWT, TLS certificate, LDAP, OCI, Alibaba Cloud,
// SPIFFE). Spec: backend/src/domains/platform/machine-identities/ce/models.
//
// Every config is the shared auth method record (identity, token policy, row version) owned by the
// machineidentities models, plus the method's own trust settings. A config answers one question at
// login: may this verified caller log in as the identity. The answer is a *Refusal, whose reason
// code reaches the failed-login audit log and is frozen.
package models

import (
	"strings"
	"time"

	"github.com/google/uuid"

	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
)

// Refusal says why a verified caller may not log in.
type Refusal struct {
	ReasonCode string
	Message    string
}

func newBase(identityID string, policy mi.AccessTokenPolicy, now time.Time) mi.AuthMethodConfigRecord {
	return mi.AuthMethodConfigRecord{ID: uuid.NewString(), IdentityID: identityID, Policy: policy.Record(), CreatedAt: now, UpdatedAt: now}
}

func splitCommaList(list string) []string {
	parts := strings.Split(list, ",")
	for i := range parts {
		parts[i] = strings.TrimSpace(parts[i])
	}
	return parts
}

func keep(current string, change *string) string {
	if change == nil {
		return current
	}
	return *change
}
