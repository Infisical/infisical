package service

import (
	"context"
	"sort"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// StateVersionPage is a page of a stack's state versions, newest first.
type StateVersionPage struct {
	Versions              []models.StateVersionRecord
	TotalCount            int
	CurrentStateVersionID *string
}

// StateSummary is what the State page shows of one version, with sensitive variable values masked.
type StateSummary struct {
	Version   *models.StateVersionRecord
	Resources []models.StateResource
	Outputs   []models.StateOutput
}

func (s *Service) ListStateVersions(ctx context.Context, actor *auth.Identity, ref store.StackRef, limit, offset int) (*StateVersionPage, error) {
	if err := s.assertCanState(ctx, actor, ref.ProjectID, ActionRead); err != nil {
		return nil, err
	}
	versions, total, err := s.deps.Stores.StateVersions.List(ctx, ref, limit, offset)
	if err != nil {
		return nil, err
	}
	stack, err := s.FindStackForProject(ctx, ref)
	if err != nil {
		return nil, err
	}
	return &StateVersionPage{Versions: versions, TotalCount: total, CurrentStateVersionID: stack.CurrentStateVersionID()}, nil
}

// CurrentState is nil for a stack that has no state yet.
func (s *Service) CurrentState(ctx context.Context, actor *auth.Identity, ref store.StackRef) (*StateSummary, error) {
	if err := s.assertCanState(ctx, actor, ref.ProjectID, ActionRead); err != nil {
		return nil, err
	}
	stack, err := s.FindStackForProject(ctx, ref)
	if err != nil {
		return nil, err
	}
	if stack.CurrentStateVersionID() == nil {
		return nil, nil
	}
	return s.summarize(ctx, ref, *stack.CurrentStateVersionID())
}

func (s *Service) StateVersion(ctx context.Context, actor *auth.Identity, ref store.StackRef, stateVersionID string) (*StateSummary, error) {
	if err := s.assertCanState(ctx, actor, ref.ProjectID, ActionRead); err != nil {
		return nil, err
	}
	return s.summarize(ctx, ref, stateVersionID)
}

// RawState is the state file as the engine wrote it, secrets included, which is why it needs read-raw.
func (s *Service) RawState(ctx context.Context, actor *auth.Identity, ref store.StackRef, stateVersionID string) (*models.StateVersionRecord, []byte, error) {
	if err := s.assertCanState(ctx, actor, ref.ProjectID, ActionReadRaw); err != nil {
		return nil, nil, err
	}
	version, err := s.deps.Stores.StateVersions.FindByID(ctx, ref, stateVersionID)
	if err != nil {
		return nil, nil, err
	}
	var encrypted []byte
	if version != nil {
		if encrypted, err = s.deps.Stores.StateVersions.FindEncryptedState(ctx, version.ID); err != nil {
			return nil, nil, err
		}
	}
	if version == nil || encrypted == nil {
		return nil, nil, errutil.NotFound("State version '%s' not found", stateVersionID)
	}
	cipher, err := s.deps.Ciphers.ProjectCipher(ctx, ref.ProjectID)
	if err != nil {
		return nil, nil, err
	}
	state, err := cipher.Decrypt(encrypted)
	if err != nil {
		return nil, nil, err
	}
	return version, state, nil
}

func (s *Service) assertCanState(ctx context.Context, actor *auth.Identity, projectID, action string) error {
	permission, err := s.deps.Permission.IacPermission(ctx, actor, projectID)
	if err != nil {
		return err
	}
	return permission.Assert(action, SubjectState)
}

func (s *Service) summarize(ctx context.Context, ref store.StackRef, stateVersionID string) (*StateSummary, error) {
	version, err := s.deps.Stores.StateVersions.FindByID(ctx, ref, stateVersionID)
	if err != nil {
		return nil, err
	}
	var encrypted []byte
	if version != nil {
		if encrypted, err = s.deps.Stores.StateVersions.FindEncryptedSummary(ctx, version.ID); err != nil {
			return nil, err
		}
	}
	if version == nil || encrypted == nil {
		return nil, errutil.NotFound("State version '%s' not found", stateVersionID)
	}
	cipher, err := s.deps.Ciphers.ProjectCipher(ctx, ref.ProjectID)
	if err != nil {
		return nil, err
	}
	raw, err := cipher.Decrypt(encrypted)
	if err != nil {
		return nil, err
	}
	summary, err := models.ParseStateSummary(raw)
	if err != nil {
		return nil, err
	}
	secrets, err := s.sensitiveVariableValues(ctx, cipher, ref)
	if err != nil {
		return nil, err
	}
	return &StateSummary{Version: version, Resources: summary.ListResources(secrets), Outputs: summary.ListOutputs(secrets)}, nil
}

// sensitiveVariableValues are the sensitive values a stack's runs can see, deduplicated and longest first so a value
// that contains another is masked whole. An overridden project value is included: a run queued before the override
// may have printed it.
func (s *Service) sensitiveVariableValues(ctx context.Context, cipher Cipher, ref store.StackRef) ([]string, error) {
	variables, err := s.deps.Stores.Variables.ListForStack(ctx, ref)
	if err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	var secrets []string
	for _, variable := range variables {
		if !variable.IsSensitive() {
			continue
		}
		plain, err := cipher.Decrypt(variable.EncryptedValue())
		if err != nil {
			return nil, err
		}
		for _, secret := range models.SensitiveStringsOf(string(plain), variable.IsHcl()) {
			if !seen[secret] {
				seen[secret] = true
				secrets = append(secrets, secret)
			}
		}
	}
	sort.SliceStable(secrets, func(i, j int) bool { return len(secrets[i]) > len(secrets[j]) })
	return secrets, nil
}

// ImportedState is a state an import made current, and the version it replaced for the audit log.
type ImportedState struct {
	Version                *models.StateVersionRecord
	StackName              string
	ReplacedStateVersionID *string
	ReplacedVersion        *int
}

// ImportState reads and encrypts the file before taking the stack's lock: both are slow for a large state.
func (s *Service) ImportState(ctx context.Context, actor *auth.Identity, ref store.StackRef, raw []byte) (*ImportedState, error) {
	if err := s.assertCanState(ctx, actor, ref.ProjectID, ActionImport); err != nil {
		return nil, err
	}
	if _, err := s.FindStackForProject(ctx, ref); err != nil {
		return nil, err
	}
	cipher, err := s.deps.Ciphers.ProjectCipher(ctx, ref.ProjectID)
	if err != nil {
		return nil, err
	}
	secrets, err := s.sensitiveVariableValues(ctx, cipher, ref)
	if err != nil {
		return nil, err
	}
	document, err := models.ReadStateForStorage(raw, true, secrets)
	if err != nil {
		return nil, err
	}
	encryptedState, err := cipher.Encrypt(raw)
	if err != nil {
		return nil, err
	}
	encryptedSummary, err := cipher.Encrypt(document.Summary.Serialize())
	if err != nil {
		return nil, err
	}

	var imported *ImportedState
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		stack, err := lockStack(ctx, &st, ref)
		if err != nil {
			return err
		}
		replacedID := stack.CurrentStateVersionID()
		var replaced *models.StateVersionRecord
		if replacedID != nil {
			if replaced, err = st.StateVersions.FindByID(ctx, ref, *replacedID); err != nil {
				return err
			}
		}
		if err := replaced.AssertReplaceableBy(document.Checksum); err != nil {
			return err
		}
		previous, err := st.StateVersions.FindLatestVersionNumber(ctx, ref.StackID)
		if err != nil {
			return err
		}
		var userID *string
		if id := userIDOf(actor); id != "" {
			userID = &id
		}
		version := models.NewStateVersion(models.NewStateVersionInput{
			ProjectID: ref.ProjectID, StackID: ref.StackID, PreviousVersion: previous, CreatedByUserID: userID,
			Checksum: document.Checksum, Lineage: document.Lineage, ResourceCount: document.ResourceCount,
			SizeBytes: document.SizeBytes, Now: s.deps.Now(),
		})
		if err := stack.RecordImportedState(userID, version.ID); err != nil {
			return err
		}
		if err := st.StateVersions.Insert(ctx, &version, encryptedState, encryptedSummary); err != nil {
			return err
		}
		if err := st.Stacks.Save(ctx, stack); err != nil {
			return err
		}
		imported = &ImportedState{Version: &version, StackName: stack.Name(), ReplacedStateVersionID: replacedID}
		if replaced != nil {
			imported.ReplacedVersion = &replaced.Version
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return imported, nil
}
