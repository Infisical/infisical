package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// evictAfterCommit drops the cached project data key once the change is visible to other readers.
func (s *DataKeys) evictAfterCommit(tx *pgtx.Tx, projectID string) {
	cache := s.deps.Cache
	if cache == nil {
		return
	}
	tx.AfterCommit(func(ctx context.Context) {
		if err := cache.Evict(ctx, projectID); err != nil {
			s.logger.ErrorContext(ctx, "KMS: failed to evict a project data key after its key changed", slog.String("projectId", projectID), slog.Any("err", err))
		}
	})
}

// UseInternalKms moves the project's data key under a new Infisical-managed
// key. A project already on one keeps it.
func (s *DataKeys) UseInternalKms(ctx context.Context, projectID string) (*models.KmsKeyDetails, error) {
	return s.switchProjectKey(ctx, projectID, nil)
}

// UseExternalKms moves the project's data key under an external KMS key of the same organization.
func (s *DataKeys) UseExternalKms(ctx context.Context, projectID string, kmsID uuid.UUID) (*models.KmsKeyDetails, error) {
	return s.switchProjectKey(ctx, projectID, &kmsID)
}

// switchProjectKey re-wraps the project's data key under another KMS key. The
// data key itself does not change, so no secret is re-encrypted.
func (s *DataKeys) switchProjectKey(ctx context.Context, projectID string, externalKmsID *uuid.UUID) (*models.KmsKeyDetails, error) {
	found, err := findProjectKey(ctx, s.deps.Stores, projectID)
	if err != nil {
		return nil, err
	}
	keyed, currentKey, err := s.ensureProjectKmsKey(ctx, found)
	if err != nil {
		return nil, err
	}
	if externalKmsID == nil && currentKey.IsReserved {
		details := currentKey.Details()
		details.IsExternal = false
		return details, nil
	}

	var target *models.KmsKey
	if externalKmsID != nil {
		if target, err = requireKey(ctx, s.deps.Stores, *externalKmsID); err != nil {
			return nil, err
		}
		if err := target.AssertInOrg(keyed.OrgID, ""); err != nil {
			return nil, err
		}
	} else if target, err = models.NewReservedKey(keyed.OrgID, s.deps.RootKey); err != nil {
		return nil, err
	}

	projectKey, dataKey, err := s.ensureProjectDataKey(ctx, keyed, currentKey)
	if err != nil {
		return nil, err
	}
	// The provider call of an external target happens here, before the transaction.
	sealed, err := s.cipher.sealDataKey(ctx, target, dataKey)
	if err != nil {
		return nil, err
	}

	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		s.evictAfterCommit(tx, projectID)
		if externalKmsID == nil {
			if err := st.Keys.Insert(ctx, target); err != nil {
				return err
			}
		} else if err := assertWrappedUnderStoredInputs(ctx, st, target); err != nil {
			return err
		}
		expected, err := projectKey.SwitchTo(target.ID, sealed)
		if err != nil {
			return err
		}
		switched, err := st.ProjectKeys.SwitchKey(ctx, projectKey, expected)
		if err != nil {
			return err
		}
		if !switched {
			return errutil.Conflict("The project's KMS key changed while this request was in flight, so it was left unchanged. Retry the change.")
		}
		if currentKey.IsReserved {
			return st.Keys.Delete(ctx, currentKey.ID)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	details := target.Details()
	// TS reports whether the key being replaced was external, and clients read it that way.
	details.IsExternal = !currentKey.IsReserved
	return details, nil
}

// ProjectKeyBackup exports the project's data key encrypted under the organization's KMS key.
func (s *DataKeys) ProjectKeyBackup(ctx context.Context, projectID string) (string, error) {
	projectKey, dataKey, err := s.resolveProjectKey(ctx, projectID)
	if err != nil {
		return "", err
	}
	_, orgKmsKey, err := s.orgKmsKey(ctx, projectKey.OrgID)
	if err != nil {
		return "", err
	}
	sealed, err := s.cipher.sealDataKey(ctx, orgKmsKey, dataKey)
	if err != nil {
		return "", err
	}
	backup, err := projectKey.Backup(models.EncryptedDataKey{KmsKeyID: orgKmsKey.ID, EncryptedDataKey: sealed, OrgID: orgKmsKey.OrgID})
	if err != nil {
		return "", err
	}
	return backup.String(), nil
}

// LoadProjectKeyBackup restores the project's data key from a backup, under a new Infisical-managed key.
func (s *DataKeys) LoadProjectKeyBackup(ctx context.Context, projectID, backup string) (*models.KmsKeyDetails, error) {
	projectKey, err := findProjectKey(ctx, s.deps.Stores, projectID)
	if err != nil {
		return nil, err
	}
	parsed, err := models.ParseProjectKeyBackup(backup, projectID)
	if err != nil {
		return nil, err
	}
	backupKeyID, err := uuid.Parse(parsed.KmsKeyID)
	if err != nil {
		return nil, notFoundKeyText(parsed.KmsKeyID)
	}
	backupKey, err := requireKey(ctx, s.deps.Stores, backupKeyID)
	if err != nil {
		return nil, err
	}
	if err := projectKey.AssertRestorable(parsed, backupKey.OrgID); err != nil {
		return nil, err
	}
	dataKey, err := s.cipher.openDataKey(ctx, backupKey, parsed.EncryptedDataKey)
	if err != nil {
		return nil, err
	}
	newKey, err := models.NewReservedKey(projectKey.OrgID, s.deps.RootKey)
	if err != nil {
		return nil, err
	}
	sealed, err := s.cipher.sealDataKey(ctx, newKey, dataKey)
	if err != nil {
		return nil, err
	}
	restored := models.EncryptedDataKey{KmsKeyID: newKey.ID, EncryptedDataKey: sealed, OrgID: newKey.OrgID}
	if err := projectKey.RestoreFrom(parsed, backupKey.OrgID, restored); err != nil {
		return nil, err
	}

	// Evicting first too: a reader that refills between the commit and the
	// after-commit eviction must not find the pre-restore entry. If the cache
	// is down the restore is refused rather than left serving the old key.
	if s.deps.Cache != nil {
		if err := s.deps.Cache.Evict(ctx, projectID); err != nil {
			return nil, err
		}
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		s.evictAfterCommit(tx, projectID)
		if err := st.Keys.Insert(ctx, newKey); err != nil {
			return err
		}
		return st.ProjectKeys.Save(ctx, projectKey)
	})
	if err != nil {
		return nil, err
	}
	return newKey.Details(), nil
}

func notFoundKeyText(id string) error {
	return errutil.NotFound("KMS with ID '%s' not found", id)
}
