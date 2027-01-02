package service

import (
	"context"
	"errors"
	"log/slog"
	"net/http"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// DataKeyCache is the Redis cache of project data keys.
type DataKeyCache interface {
	Get(ctx context.Context, projectID string) *models.EncryptedDataKey
	Set(ctx context.Context, projectID string, key models.EncryptedDataKey)
	Evict(ctx context.Context, projectID string) error
}

// DataKeyDeps are the dependencies of DataKeys.
type DataKeyDeps struct {
	Tx pgtx.Runner[Stores]
	// Stores read outside a transaction.
	Stores  Stores
	RootKey *models.RootKey
	// External is nil without the enterprise edition.
	External ExternalKMS
	// Cache is nil for migrations and scripts.
	Cache DataKeyCache
}

// DataKeys hands out the data key of an organization or project, creating
// the KMS key and the data key on first use.
type DataKeys struct {
	logger *slog.Logger
	deps   *DataKeyDeps
	cipher *keyCipher
}

func NewDataKeys(logger *slog.Logger, deps *DataKeyDeps) *DataKeys {
	return &DataKeys{
		logger: logger.With(slog.String("service", "kms-data-key")), deps: deps,
		cipher: &keyCipher{stores: deps.Stores, rootKey: deps.RootKey, external: deps.External},
	}
}

// Within returns the service joined to a caller's transaction: it reads the
// caller's uncommitted rows and never touches the cache, whose entries could
// outlive a rollback. Any error means the caller must roll back.
func (s *DataKeys) Within(tx *pgtx.Tx, stores Stores) *DataKeys {
	deps := *s.deps
	deps.Tx, deps.Stores, deps.Cache = s.deps.Tx.Within(tx), stores, nil
	return &DataKeys{logger: s.logger, deps: &deps, cipher: s.cipher.on(stores)}
}

func claimConflict(what string) error {
	return errutil.Conflict("The %s was set by another request while this one was running. Retry the request.", what)
}

func isNotFound(err error) bool {
	var e *errutil.Error
	return errors.As(err, &e) && e.Status == http.StatusNotFound
}

// assertWrappedUnderStoredInputs locks an external key and refuses when its
// provider inputs were replaced since wrappedBy was read: a data key wrapped
// under the old inputs might not open under the new ones.
func assertWrappedUnderStoredInputs(ctx context.Context, st Stores, wrappedBy *models.KmsKey) error {
	if !wrappedBy.IsExternal() {
		return nil
	}
	stored, err := st.Keys.FindForUpdate(ctx, wrappedBy.ID)
	if err != nil {
		return err
	}
	if stored == nil || !stored.HasSameProviderInputsAs(wrappedBy) {
		return errutil.Conflict("The external KMS with ID '%s' was changed while this request was running. Retry the request.", wrappedBy.ID)
	}
	return nil
}

func findOrgKey(ctx context.Context, st Stores, orgID uuid.UUID) (*models.OrganizationKey, error) {
	key, err := st.OrganizationKeys.Find(ctx, orgID)
	if err != nil {
		return nil, err
	}
	if key == nil {
		return nil, errutil.NotFound("Organization with ID '%s' not found", orgID)
	}
	return key, nil
}

func findProjectKey(ctx context.Context, st Stores, projectID string) (*models.ProjectKey, error) {
	key, err := st.ProjectKeys.Find(ctx, projectID)
	if err != nil {
		return nil, err
	}
	if key == nil {
		return nil, errutil.NotFound("Project with ID '%s' not found", projectID)
	}
	return key, nil
}

// OrganizationCipher returns the cipher of the organization's data key.
func (s *DataKeys) OrganizationCipher(ctx context.Context, orgID uuid.UUID) (*models.CipherPair, error) {
	orgKey, kmsKey, err := s.orgKmsKey(ctx, orgID)
	if err != nil {
		return nil, err
	}
	_, dataKey, err := s.ensureOrgDataKey(ctx, orgKey, kmsKey)
	if err != nil {
		return nil, err
	}
	return dataKey.CipherPair(), nil
}

// ProjectCipher returns the cipher of the project's secret-manager data key.
func (s *DataKeys) ProjectCipher(ctx context.Context, projectID string) (*models.CipherPair, error) {
	dataKey, err := s.projectDataKey(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return dataKey.CipherPair(), nil
}

// ProjectSecretManagerKmsKeyID returns the project's KMS key, creating it on first use.
func (s *DataKeys) ProjectSecretManagerKmsKeyID(ctx context.Context, projectID string) (uuid.UUID, error) {
	projectKey, err := findProjectKey(ctx, s.deps.Stores, projectID)
	if err != nil {
		return uuid.Nil, err
	}
	_, kmsKey, err := s.ensureProjectKmsKey(ctx, projectKey)
	if err != nil {
		return uuid.Nil, err
	}
	return kmsKey.ID, nil
}

// ProjectCertificateKmsKeyID returns the project's certificate KMS key, creating it on first use.
func (s *DataKeys) ProjectCertificateKmsKeyID(ctx context.Context, projectID string) (uuid.UUID, error) {
	projectKey, err := findProjectKey(ctx, s.deps.Stores, projectID)
	if err != nil {
		return uuid.Nil, err
	}
	if projectKey.CertificateKmsKeyID != nil {
		return *projectKey.CertificateKmsKeyID, nil
	}
	key, err := models.NewReservedKey(projectKey.OrgID, s.deps.RootKey)
	if err != nil {
		return uuid.Nil, err
	}
	claimed := false
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Keys.Insert(ctx, key); err != nil {
			return err
		}
		if err := projectKey.AssignCertificateKey(key.ID); err != nil {
			return err
		}
		won, err := st.ProjectKeys.ClaimCertificateKey(ctx, projectKey)
		if err != nil {
			return err
		}
		claimed = won
		if won {
			return nil
		}
		// A joined call has no savepoint to roll back to, so the losing key is deleted explicitly.
		return st.Keys.Delete(ctx, key.ID)
	})
	if err != nil {
		return uuid.Nil, err
	}
	if claimed {
		return key.ID, nil
	}
	winner, err := findProjectKey(ctx, s.deps.Stores, projectID)
	if err != nil {
		return uuid.Nil, err
	}
	if winner.CertificateKmsKeyID == nil {
		return uuid.Nil, claimConflict("project's certificate key")
	}
	return *winner.CertificateKmsKeyID, nil
}

// WrapKey encrypts key with the project's data key, bound to label.
func (s *DataKeys) WrapKey(ctx context.Context, projectID, label string, key []byte) ([]byte, error) {
	cipher, err := s.ProjectCipher(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return cipher.Encrypt(models.BuildWrappedKeyPayload(label, key))
}

// UnwrapKey returns nil when the blob was wrapped for another label or key size.
func (s *DataKeys) UnwrapKey(ctx context.Context, projectID, label string, wrappedKey []byte, keyBytes int) ([]byte, error) {
	cipher, err := s.ProjectCipher(ctx, projectID)
	if err != nil {
		return nil, err
	}
	payload, err := cipher.Decrypt(wrappedKey)
	if err != nil {
		return nil, err
	}
	return models.OpenWrappedKeyPayload(payload, label, keyBytes), nil
}

// DeleteProjectKeys deletes the Infisical-managed keys no organization or project uses any more.
func (s *DataKeys) DeleteProjectKeys(ctx context.Context, orgID uuid.UUID, kmsKeyIDs []uuid.UUID) error {
	for _, id := range kmsKeyIDs {
		err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
			key, err := st.Keys.FindByID(ctx, id)
			if err != nil || key == nil || !key.IsInfisicalManaged() {
				return err
			}
			if err := key.AssertInOrg(orgID, "KMS doesn't belong to organization"); err != nil {
				return err
			}
			referenced, err := st.ProjectKeys.ReferencesKey(ctx, id)
			if err != nil {
				return err
			}
			if !referenced {
				if referenced, err = st.OrganizationKeys.ReferencesKey(ctx, id); err != nil {
					return err
				}
			}
			if referenced {
				return nil
			}
			return st.Keys.Delete(ctx, id)
		})
		if err != nil {
			return err
		}
	}
	return nil
}

func (s *DataKeys) projectDataKey(ctx context.Context, projectID string) (*models.DataKey, error) {
	cache := s.deps.Cache
	if cache == nil {
		_, dataKey, err := s.resolveProjectKey(ctx, projectID)
		return dataKey, err
	}
	if cached := cache.Get(ctx, projectID); cached != nil {
		kmsKey, err := requireKey(ctx, s.deps.Stores, cached.KmsKeyID)
		if err == nil {
			var dataKey *models.DataKey
			if dataKey, err = s.cipher.openDataKey(ctx, kmsKey, cached.EncryptedDataKey); err == nil {
				return dataKey, nil
			}
		}
		s.logger.WarnContext(ctx, "KMS: cached project data key did not open, reading it again", slog.String("projectId", projectID), slog.Any("err", err))
	}
	projectKey, dataKey, err := s.resolveProjectKey(ctx, projectID)
	if err != nil {
		return nil, err
	}
	material, err := projectKey.Material()
	if err != nil {
		return nil, err
	}
	cache.Set(ctx, projectID, material)
	// A key switch that committed during this refill evicted before the Set
	// above; reading again catches that and drops the stale entry.
	current, err := findProjectKey(ctx, s.deps.Stores, projectID)
	if err != nil {
		return nil, err
	}
	stale := !current.HasDataKey()
	if !stale {
		currentMaterial, err := current.Material()
		stale = err != nil || !currentMaterial.Equal(material)
	}
	if stale {
		if err := cache.Evict(ctx, projectID); err != nil {
			s.logger.WarnContext(ctx, "KMS: failed to drop a stale project data key entry", slog.String("projectId", projectID), slog.Any("err", err))
		}
	}
	return dataKey, nil
}

func (s *DataKeys) resolveProjectKey(ctx context.Context, projectID string) (*models.ProjectKey, *models.DataKey, error) {
	found, err := findProjectKey(ctx, s.deps.Stores, projectID)
	if err != nil {
		return nil, nil, err
	}
	projectKey, dataKey, err := s.openProject(ctx, found)
	if err == nil || !isNotFound(err) {
		return projectKey, dataKey, err
	}
	// The key read may be gone because a switch replaced it meanwhile; retry once on the new one.
	current, findErr := findProjectKey(ctx, s.deps.Stores, projectID)
	if findErr != nil {
		return nil, nil, findErr
	}
	if sameKey(current.KmsKeyID, found.KmsKeyID) {
		return nil, nil, err
	}
	return s.openProject(ctx, current)
}

func sameKey(a, b *uuid.UUID) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

func (s *DataKeys) openProject(ctx context.Context, projectKey *models.ProjectKey) (*models.ProjectKey, *models.DataKey, error) {
	keyed, kmsKey, err := s.ensureProjectKmsKey(ctx, projectKey)
	if err != nil {
		return nil, nil, err
	}
	return s.ensureProjectDataKey(ctx, keyed, kmsKey)
}

func (s *DataKeys) orgKmsKey(ctx context.Context, orgID uuid.UUID) (*models.OrganizationKey, *models.KmsKey, error) {
	orgKey, err := findOrgKey(ctx, s.deps.Stores, orgID)
	if err != nil {
		return nil, nil, err
	}
	if orgKey.KmsKeyID != nil {
		kmsKey, err := requireKey(ctx, s.deps.Stores, *orgKey.KmsKeyID)
		return orgKey, kmsKey, err
	}
	var kmsKey *models.KmsKey
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Locks.OrgKey(ctx, orgID); err != nil {
			return err
		}
		fresh, err := findOrgKey(ctx, st, orgID)
		if err != nil {
			return err
		}
		orgKey = fresh
		kmsKey, err = s.claimKmsKey(ctx, st, fresh.OrgID, fresh.KmsKeyID, "organization's KMS key",
			func(id uuid.UUID) (bool, error) {
				if err := fresh.AssignKmsKey(id); err != nil {
					return false, err
				}
				return st.OrganizationKeys.ClaimKmsKey(ctx, fresh)
			},
			func() (*uuid.UUID, error) {
				winner, err := findOrgKey(ctx, st, orgID)
				if err != nil {
					return nil, err
				}
				orgKey = winner
				return winner.KmsKeyID, nil
			})
		return err
	})
	return orgKey, kmsKey, err
}

func (s *DataKeys) ensureProjectKmsKey(ctx context.Context, projectKey *models.ProjectKey) (*models.ProjectKey, *models.KmsKey, error) {
	if projectKey.KmsKeyID != nil {
		kmsKey, err := requireKey(ctx, s.deps.Stores, *projectKey.KmsKeyID)
		return projectKey, kmsKey, err
	}
	projectID := projectKey.ProjectID
	var kmsKey *models.KmsKey
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Locks.ProjectKey(ctx, projectID); err != nil {
			return err
		}
		fresh, err := findProjectKey(ctx, st, projectID)
		if err != nil {
			return err
		}
		projectKey = fresh
		kmsKey, err = s.claimKmsKey(ctx, st, fresh.OrgID, fresh.KmsKeyID, "project's KMS key",
			func(id uuid.UUID) (bool, error) {
				if err := fresh.AssignKmsKey(id); err != nil {
					return false, err
				}
				return st.ProjectKeys.ClaimKmsKey(ctx, fresh)
			},
			func() (*uuid.UUID, error) {
				winner, err := findProjectKey(ctx, st, projectID)
				if err != nil {
					return nil, err
				}
				projectKey = winner
				return winner.KmsKeyID, nil
			})
		return err
	})
	return projectKey, kmsKey, err
}

// claimKmsKey runs under the owner's key lock. It returns the owner's key,
// creating a reserved one when the owner (re-read under the lock) has none.
// claim writes the new key's ID into the owner's empty column; winner re-reads
// the owner when the claim was lost.
func (s *DataKeys) claimKmsKey(
	ctx context.Context, st Stores, orgID uuid.UUID, existing *uuid.UUID, what string,
	claim func(id uuid.UUID) (bool, error), winner func() (*uuid.UUID, error),
) (*models.KmsKey, error) {
	if existing != nil {
		return requireKey(ctx, st, *existing)
	}
	kmsKey, err := models.NewReservedKey(orgID, s.deps.RootKey)
	if err != nil {
		return nil, err
	}
	if err := st.Keys.Insert(ctx, kmsKey); err != nil {
		return nil, err
	}
	won, err := claim(kmsKey.ID)
	if err != nil {
		return nil, err
	}
	if won {
		return kmsKey, nil
	}
	if err := st.Keys.Delete(ctx, kmsKey.ID); err != nil {
		return nil, err
	}
	winnerID, err := winner()
	if err != nil {
		return nil, err
	}
	if winnerID == nil {
		return nil, claimConflict(what)
	}
	return requireKey(ctx, st, *winnerID)
}

func (s *DataKeys) ensureOrgDataKey(ctx context.Context, orgKey *models.OrganizationKey, kmsKey *models.KmsKey) (*models.OrganizationKey, *models.DataKey, error) {
	if orgKey.HasDataKey() {
		dataKey, err := s.cipher.openDataKey(ctx, kmsKey, orgKey.EncryptedDataKey)
		return orgKey, dataKey, err
	}
	// The provider call of an external key happens here, before the transaction.
	dataKey, err := models.GenerateDataKey()
	if err != nil {
		return nil, nil, err
	}
	sealed, err := s.cipher.sealDataKey(ctx, kmsKey, dataKey)
	if err != nil {
		return nil, nil, err
	}
	var adoptedFrom *models.KmsKey
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Locks.OrgDataKey(ctx, orgKey.OrgID); err != nil {
			return err
		}
		fresh, err := findOrgKey(ctx, st, orgKey.OrgID)
		if err != nil {
			return err
		}
		orgKey = fresh
		if !fresh.HasDataKey() {
			if err := assertWrappedUnderStoredInputs(ctx, st, kmsKey); err != nil {
				return err
			}
			if err := fresh.AssignDataKey(sealed); err != nil {
				return err
			}
			won, err := st.OrganizationKeys.ClaimDataKey(ctx, fresh)
			if err != nil || won {
				return err
			}
			if orgKey, err = findOrgKey(ctx, st, orgKey.OrgID); err != nil {
				return err
			}
			if !orgKey.HasDataKey() {
				return claimConflict("organization's data key")
			}
		}
		adoptedFrom, err = wrappingKey(ctx, st, orgKey.KmsKeyID, kmsKey)
		return err
	})
	if err != nil {
		return nil, nil, err
	}
	if adoptedFrom == nil {
		return orgKey, dataKey, nil
	}
	dataKey, err = s.cipher.openDataKey(ctx, adoptedFrom, orgKey.EncryptedDataKey)
	return orgKey, dataKey, err
}

func (s *DataKeys) ensureProjectDataKey(ctx context.Context, projectKey *models.ProjectKey, kmsKey *models.KmsKey) (*models.ProjectKey, *models.DataKey, error) {
	if projectKey.HasDataKey() {
		dataKey, err := s.cipher.openDataKey(ctx, kmsKey, projectKey.EncryptedDataKey)
		return projectKey, dataKey, err
	}
	dataKey, err := models.GenerateDataKey()
	if err != nil {
		return nil, nil, err
	}
	sealed, err := s.cipher.sealDataKey(ctx, kmsKey, dataKey)
	if err != nil {
		return nil, nil, err
	}
	projectID := projectKey.ProjectID
	var adoptedFrom *models.KmsKey
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Locks.ProjectDataKey(ctx, projectID); err != nil {
			return err
		}
		fresh, err := findProjectKey(ctx, st, projectID)
		if err != nil {
			return err
		}
		projectKey = fresh
		if !fresh.HasDataKey() {
			if err := assertWrappedUnderStoredInputs(ctx, st, kmsKey); err != nil {
				return err
			}
			if err := fresh.AssignDataKey(sealed); err != nil {
				return err
			}
			won, err := st.ProjectKeys.ClaimDataKey(ctx, fresh)
			if err != nil || won {
				return err
			}
			if projectKey, err = findProjectKey(ctx, st, projectID); err != nil {
				return err
			}
			if !projectKey.HasDataKey() {
				return claimConflict("project's data key")
			}
		}
		adoptedFrom, err = wrappingKey(ctx, st, projectKey.KmsKeyID, kmsKey)
		return err
	})
	if err != nil {
		return nil, nil, err
	}
	if adoptedFrom == nil {
		return projectKey, dataKey, nil
	}
	dataKey, err = s.cipher.openDataKey(ctx, adoptedFrom, projectKey.EncryptedDataKey)
	return projectKey, dataKey, err
}

// wrappingKey returns the key that wraps a data key another request stored,
// which is not always the key this request sealed its own data key with.
func wrappingKey(ctx context.Context, st Stores, ownerKeyID *uuid.UUID, sealedWith *models.KmsKey) (*models.KmsKey, error) {
	if ownerKeyID == nil || *ownerKeyID == sealedWith.ID {
		return sealedWith, nil
	}
	return requireKey(ctx, st, *ownerKeyID)
}
