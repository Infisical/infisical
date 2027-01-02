package service

import (
	"context"
	"fmt"
	"math"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Both limits hold for a project's own variables and again for each stack's. Every job start decrypts and sends the
// project's values and the stack's in one answer, so their total is what one request costs the server.
const (
	MaxVariablesPerScope = 1000
	maxScopeValueBytes   = 4 * 1024 * 1024
)

// VariableView is a variable and its value; Value is nil for a sensitive variable or an actor who cannot read values.
type VariableView struct {
	Variable *models.Variable
	Value    *string
}

// NewVariableInput is a variable to create in scope: StackID nil is the project's own variables.
type NewVariableInput struct {
	Scope      store.VariableScope
	Attributes models.VariableAttributes
	Value      string
}

// VariableUpdate names what to change; nil fields keep their value.
type VariableUpdate struct {
	Key         *string
	Category    *models.VariableCategory
	Value       *string
	IsSensitive *bool
	IsHcl       *bool
	Description *string
}

func scopeName(scope store.VariableScope) string {
	if scope.StackID != nil {
		return "stack"
	}
	return "project"
}

func variablesLockKey(scope store.VariableScope) string {
	if scope.StackID != nil {
		return "iac-variables:" + *scope.StackID
	}
	return "iac-variables:" + scope.ProjectID
}

// changeActionFor is the action a change needs: any change to an environment variable is manage-environment.
func changeActionFor(category models.VariableCategory, terraformAction string) string {
	if category == models.VariableCategoryEnvironment {
		return ActionManageEnvironment
	}
	return terraformAction
}

func assertValueSize(value string) error {
	if len(value) > models.VariableMaxValueBytes {
		return errutil.BadRequest("A variable value cannot be larger than %d KB", models.VariableMaxValueBytes/1024)
	}
	return nil
}

func assertScopeTotal(totalBytes int, scope store.VariableScope) error {
	if totalBytes <= maxScopeValueBytes {
		return nil
	}
	megabytes := math.Ceil(float64(totalBytes)/(1024*1024)*10) / 10
	name := scopeName(scope)
	return errutil.DailyQuotaExceeded("This would bring the %s's variable values to %s MB. A %s's variable values can total at most %d MB.",
		name, fmt.Sprintf("%.1f", megabytes), name, maxScopeValueBytes/(1024*1024))
}

// ListVariables lists a scope's own variables, without the ones a stack inherits.
func (s *Service) ListVariables(ctx context.Context, actor *auth.Identity, scope store.VariableScope) ([]VariableView, error) {
	permission, err := s.deps.Permission.IacPermission(ctx, actor, scope.ProjectID)
	if err != nil {
		return nil, err
	}
	if err := permission.Assert(ActionRead, SubjectVariables); err != nil {
		return nil, err
	}
	if err := s.assertStackExists(ctx, scope); err != nil {
		return nil, err
	}
	variables, err := s.deps.Stores.Variables.ListByScope(ctx, scope)
	if err != nil {
		return nil, err
	}
	return s.views(ctx, scope.ProjectID, variables, true)
}

// CreateVariable validates before encrypting, so a bad key costs no KMS call.
func (s *Service) CreateVariable(ctx context.Context, actor *auth.Identity, in NewVariableInput) (*VariableView, error) {
	permission, err := s.deps.Permission.IacPermission(ctx, actor, in.Scope.ProjectID)
	if err != nil {
		return nil, err
	}
	if err := permission.Assert(changeActionFor(in.Attributes.Category, ActionCreate), SubjectVariables); err != nil {
		return nil, err
	}
	if err := assertValueSize(in.Value); err != nil {
		return nil, err
	}
	if err := s.assertStackExists(ctx, in.Scope); err != nil {
		return nil, err
	}
	variable, err := models.NewVariable(in.Scope.ProjectID, in.Scope.StackID, in.Attributes, []byte{}, s.deps.Now())
	if err != nil {
		return nil, err
	}
	encrypted, err := s.encrypt(ctx, in.Scope.ProjectID, in.Value)
	if err != nil {
		return nil, err
	}
	if err := variable.Update(models.VariableChange{EncryptedValue: encrypted}, s.deps.Now()); err != nil {
		return nil, err
	}

	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		// Two saves checked at once would otherwise both fit under the limits and together pass them.
		if err := st.Locks.Lock(ctx, variablesLockKey(in.Scope)); err != nil {
			return err
		}
		if in.Scope.StackID != nil {
			stack, err := st.Stacks.FindByID(ctx, store.StackRef{ProjectID: in.Scope.ProjectID, StackID: *in.Scope.StackID})
			if err != nil {
				return err
			}
			if stack == nil {
				return errutil.NotFound("Stack '%s' not found", *in.Scope.StackID)
			}
		}
		count, err := st.Variables.CountByScope(ctx, in.Scope)
		if err != nil {
			return err
		}
		if count >= MaxVariablesPerScope {
			return errutil.DailyQuotaExceeded("A %s can hold at most %d variables of its own", scopeName(in.Scope), MaxVariablesPerScope)
		}
		total, err := st.Variables.TotalValueBytesByScope(ctx, in.Scope, "")
		if err != nil {
			return err
		}
		if err := assertScopeTotal(total+len(encrypted), in.Scope); err != nil {
			return err
		}
		return st.Variables.Insert(ctx, variable)
	})
	if err != nil {
		return nil, err
	}
	return s.view(ctx, variable, permission.Can(ActionRead, SubjectVariables))
}

// UpdateVariable refuses a member who can change no variable at all before the value is encrypted.
func (s *Service) UpdateVariable(ctx context.Context, actor *auth.Identity, scope store.VariableScope, variableID string, update VariableUpdate) (*VariableView, error) {
	permission, err := s.deps.Permission.IacPermission(ctx, actor, scope.ProjectID)
	if err != nil {
		return nil, err
	}
	if !permission.Can(ActionEdit, SubjectVariables) {
		if err := permission.Assert(ActionManageEnvironment, SubjectVariables); err != nil {
			return nil, err
		}
	}
	// A variable moving into or out of the environment category is an environment variable change.
	if update.Category != nil {
		if err := permission.Assert(changeActionFor(*update.Category, ActionEdit), SubjectVariables); err != nil {
			return nil, err
		}
	}
	var encrypted []byte
	if update.Value != nil {
		if err := assertValueSize(*update.Value); err != nil {
			return nil, err
		}
		if encrypted, err = s.encrypt(ctx, scope.ProjectID, *update.Value); err != nil {
			return nil, err
		}
	}

	var variable *models.Variable
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		// Also orders this read after any concurrent change to the variable's category.
		if err := st.Locks.Lock(ctx, variablesLockKey(scope)); err != nil {
			return err
		}
		found, err := st.Variables.FindByID(ctx, scope, variableID)
		if err != nil {
			return err
		}
		if found == nil {
			return errutil.NotFound("Variable '%s' not found", variableID)
		}
		if err := permission.Assert(changeActionFor(found.Category(), ActionEdit), SubjectVariables); err != nil {
			return err
		}
		if encrypted != nil {
			total, err := st.Variables.TotalValueBytesByScope(ctx, scope, variableID)
			if err != nil {
				return err
			}
			if err := assertScopeTotal(total+len(encrypted), scope); err != nil {
				return err
			}
		}
		change := models.VariableChange{
			Key: update.Key, Category: update.Category, IsSensitive: update.IsSensitive, IsHcl: update.IsHcl,
			Description: update.Description, EncryptedValue: encrypted,
		}
		if err := found.Update(change, s.deps.Now()); err != nil {
			return err
		}
		variable = found
		return st.Variables.Save(ctx, found)
	})
	if err != nil {
		return nil, err
	}
	return s.view(ctx, variable, permission.Can(ActionRead, SubjectVariables))
}

// DeleteVariable checks the permission for the variable's category once it is found.
func (s *Service) DeleteVariable(ctx context.Context, actor *auth.Identity, scope store.VariableScope, variableID string) (*models.Variable, error) {
	permission, err := s.deps.Permission.IacPermission(ctx, actor, scope.ProjectID)
	if err != nil {
		return nil, err
	}
	var variable *models.Variable
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		if err := st.Locks.Lock(ctx, variablesLockKey(scope)); err != nil {
			return err
		}
		found, err := st.Variables.FindByID(ctx, scope, variableID)
		if err != nil {
			return err
		}
		if found == nil {
			return errutil.NotFound("Variable '%s' not found", variableID)
		}
		if err := permission.Assert(changeActionFor(found.Category(), ActionDelete), SubjectVariables); err != nil {
			return err
		}
		variable = found
		return st.Variables.Delete(ctx, found)
	})
	if err != nil {
		return nil, err
	}
	return variable, nil
}

// assertStackExists keeps a missing stack from listing as empty or failing a create on its foreign key.
func (s *Service) assertStackExists(ctx context.Context, scope store.VariableScope) error {
	if scope.StackID == nil {
		return nil
	}
	_, err := s.FindStackForProject(ctx, store.StackRef{ProjectID: scope.ProjectID, StackID: *scope.StackID})
	return err
}

func (s *Service) encrypt(ctx context.Context, projectID, value string) ([]byte, error) {
	cipher, err := s.deps.Ciphers.ProjectCipher(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return cipher.Encrypt([]byte(value))
}

// views opens the project's data key once for the whole list: with an external KMS that is a remote call.
func (s *Service) views(ctx context.Context, projectID string, variables []*models.Variable, canRead bool) ([]VariableView, error) {
	out := make([]VariableView, len(variables))
	var cipher Cipher
	for i, variable := range variables {
		out[i].Variable = variable
		if variable.IsSensitive() || !canRead {
			continue
		}
		if cipher == nil {
			var err error
			if cipher, err = s.deps.Ciphers.ProjectCipher(ctx, projectID); err != nil {
				return nil, err
			}
		}
		plain, err := cipher.Decrypt(variable.EncryptedValue())
		if err != nil {
			return nil, err
		}
		value := string(plain)
		out[i].Value = &value
	}
	return out, nil
}

func (s *Service) view(ctx context.Context, variable *models.Variable, canRead bool) (*VariableView, error) {
	views, err := s.views(ctx, variable.ProjectID(), []*models.Variable{variable}, canRead)
	if err != nil {
		return nil, err
	}
	return &views[0], nil
}
