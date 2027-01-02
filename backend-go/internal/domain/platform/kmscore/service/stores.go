// Package service holds the KMS Core use cases: loading the root key at boot,
// the org and project data keys every product encrypts with, and KMS key
// operations.
package service

import (
	"github.com/infisical/api/internal/domain/platform/kmscore/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Stores are the KMS Core stores bound to one connection, a transaction's inside Run.
type Stores struct {
	Keys             store.KeyStore
	KeyVersions      store.KeyVersionStore
	OrganizationKeys store.OrganizationKeyStore
	ProjectKeys      store.ProjectKeyStore
	RootKeyConfigs   store.RootKeyConfigStore
	KekHistory       store.KekHistoryStore
	LegacyKeys       store.LegacyKeyStore
	// Locks only work inside Run.
	Locks store.Locks
}

// NewPostgresStores builds Stores on conn; pass it to pgtx.NewRunner.
func NewPostgresStores(conn pgtx.Conn) Stores {
	return Stores{
		Keys: store.NewPostgresKeys(conn), KeyVersions: store.NewPostgresKeyVersions(conn),
		OrganizationKeys: store.NewPostgresOrganizationKeys(conn), ProjectKeys: store.NewPostgresProjectKeys(conn),
		RootKeyConfigs: store.NewPostgresRootKeyConfigs(conn), KekHistory: store.NewPostgresKekHistory(conn),
		LegacyKeys: store.NewPostgresLegacyKeys(conn), Locks: store.NewPostgresLocks(conn),
	}
}
