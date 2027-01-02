package server

import (
	"testing"

	syncmodels "github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
)

// The destination table is the one source of each destination's connection app and capabilities;
// a provider definition that disagrees with it would let the API and the job worker diverge.
func TestSecretSyncProviderDefinitionsMatchDestinationTable(t *testing.T) {
	for _, def := range provider.All() {
		info := syncmodels.Destination(def.Destination).Info()
		if info.Name == "" {
			t.Errorf("%s: not in the destination table", def.Destination)
			continue
		}
		if def.Connection != info.Connection || def.CanImportSecrets != info.CanImportSecrets ||
			def.CanRemoveSecretsOnDeletion != info.CanRemoveSecretsOnDeletion || def.Deferred() != info.Deferred {
			t.Errorf("%s: definition {%s import=%v remove=%v deferred=%v} != table {%s import=%v remove=%v deferred=%v}",
				def.Destination, def.Connection, def.CanImportSecrets, def.CanRemoveSecretsOnDeletion, def.Deferred(),
				info.Connection, info.CanImportSecrets, info.CanRemoveSecretsOnDeletion, info.Deferred)
		}
	}
}
