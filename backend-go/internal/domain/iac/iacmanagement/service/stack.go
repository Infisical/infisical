package service

import (
	"context"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// StackOverview is a stack with its most recent run, nil when the actor cannot read runs or the stack has none.
type StackOverview struct {
	Stack     *models.Stack
	LatestRun *models.Run
}

// StackAttributes are the parts of a stack a create or update sets; nil parts keep their value.
type StackAttributes struct {
	Name        *string
	Description *string
	Settings    *models.SettingsChange
	Source      *models.SourceChange
}

func (s *Service) ListStacks(ctx context.Context, actor *auth.Identity, projectID string) ([]StackOverview, error) {
	permission, err := s.assertCanReadStacks(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	stacks, err := s.deps.Stores.Stacks.ListByProjectID(ctx, projectID)
	if err != nil {
		return nil, err
	}
	latest := map[string]*models.Run{}
	if permission.Can(ActionRead, SubjectRuns) {
		runs, err := s.deps.Stores.Runs.ListLatestByProjectID(ctx, projectID)
		if err != nil {
			return nil, err
		}
		for _, run := range runs {
			latest[run.Record().StackID] = run
		}
	}
	out := make([]StackOverview, len(stacks))
	for i, stack := range stacks {
		out[i] = StackOverview{Stack: visibleTo(permission, stack), LatestRun: latest[stack.ID()]}
	}
	return out, nil
}

func (s *Service) GetStack(ctx context.Context, actor *auth.Identity, ref store.StackRef) (*models.Stack, error) {
	permission, err := s.assertCanReadStacks(ctx, actor, ref.ProjectID)
	if err != nil {
		return nil, err
	}
	stack, err := s.deps.Stores.Stacks.FindByID(ctx, ref)
	if err == nil && stack == nil {
		stack, err = s.findStackOnPrimary(ctx, ref)
	}
	if err != nil {
		return nil, err
	}
	if stack == nil {
		return nil, errutil.NotFound("Stack '%s' not found", ref.StackID)
	}
	return visibleTo(permission, stack), nil
}

// FindStackForProject skips the permission check, for a caller that has made its own.
func (s *Service) FindStackForProject(ctx context.Context, ref store.StackRef) (*models.Stack, error) {
	stack, err := s.findStackOnPrimary(ctx, ref)
	if err != nil {
		return nil, err
	}
	if stack == nil {
		return nil, errutil.NotFound("Stack '%s' not found", ref.StackID)
	}
	return stack, nil
}

func (s *Service) CreateStack(ctx context.Context, actor *auth.Identity, projectID, name string, attrs StackAttributes) (*models.Stack, error) {
	if err := s.assertCanEditSettings(ctx, actor, projectID); err != nil {
		return nil, err
	}
	description := ""
	if attrs.Description != nil {
		description = *attrs.Description
	}
	stack, err := models.NewStack(models.NewStackInput{
		ProjectID: projectID, Name: name, Description: description,
		Settings: attrs.Settings, Source: attrs.Source, Now: s.deps.Now(),
	})
	if err != nil {
		return nil, err
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		// Two creates checked at once would otherwise both fit under the limit and together pass it.
		if err := st.Locks.Lock(ctx, store.ProjectLockKey(projectID)); err != nil {
			return err
		}
		count, err := st.Stacks.CountByProjectID(ctx, projectID)
		if err != nil {
			return err
		}
		if count >= store.MaxStacksPerProject {
			return errutil.DailyQuotaExceeded("A project can hold at most %d stacks", store.MaxStacksPerProject)
		}
		return st.Stacks.Insert(ctx, stack)
	})
	if err != nil {
		return nil, err
	}
	return stack, nil
}

func (s *Service) UpdateStack(ctx context.Context, actor *auth.Identity, ref store.StackRef, attrs StackAttributes) (*models.Stack, error) {
	if err := s.assertCanEditSettings(ctx, actor, ref.ProjectID); err != nil {
		return nil, err
	}
	if attrs.Name == nil && attrs.Description == nil && attrs.Settings == nil && attrs.Source == nil {
		return nil, errutil.BadRequest("Nothing to update")
	}
	var updated *models.Stack
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		stack, err := lockStack(ctx, &st, ref)
		if err != nil {
			return err
		}
		if err := stack.Describe(attrs.Name, attrs.Description); err != nil {
			return err
		}
		switch {
		case attrs.Settings != nil:
			source := models.SourceChange{}
			if attrs.Source != nil {
				source = *attrs.Source
			}
			err = stack.Configure(*attrs.Settings, source)
		case attrs.Source != nil:
			err = stack.SetSource(*attrs.Source)
		}
		if err != nil {
			return err
		}
		updated = stack
		return st.Stacks.Save(ctx, stack)
	})
	return updated, err
}

// DeletedStack is a deleted stack and the version number of the state deleted with it, nil when it had none.
type DeletedStack struct {
	Stack               *models.Stack
	DeletedStateVersion *int
}

// DeleteStack deletes the stack's state, runs and variables with it. Nothing the stack manages is destroyed.
func (s *Service) DeleteStack(ctx context.Context, actor *auth.Identity, ref store.StackRef) (*DeletedStack, error) {
	permission, err := s.deps.Permission.IacPermission(ctx, actor, ref.ProjectID)
	if err != nil {
		return nil, err
	}
	if err := permission.Assert(ActionEdit, SubjectSettings); err != nil {
		return nil, err
	}
	var deleted *DeletedStack
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		stack, err := lockStack(ctx, &st, ref)
		if err != nil {
			return err
		}
		if err := stack.AssertDeletable(); err != nil {
			return err
		}
		// A run waiting for a gateway holds no lock yet, and a pull request plan never does.
		active, err := st.Runs.CountActive(ctx, ref.StackID, nil)
		if err != nil {
			return err
		}
		if active > 0 {
			return errutil.Conflict("The stack has runs that have not finished. Wait for them, or cancel them, before deleting the stack.")
		}
		// Deleting the stack deletes its variables, state and runs, so it needs what deleting each of them would.
		scope := store.VariableScope{ProjectID: ref.ProjectID, StackID: &ref.StackID}
		if err := st.Locks.Lock(ctx, store.VariablesLockKey(scope)); err != nil {
			return err
		}
		variables, err := st.Variables.ListByScope(ctx, scope)
		if err != nil {
			return err
		}
		for _, action := range variableDeleteActions(variables) {
			if err := permission.Assert(action, SubjectVariables); err != nil {
				return err
			}
		}
		var stateVersion *int
		if id := stack.CurrentStateVersionID(); id != nil {
			current, err := st.StateVersions.FindByID(ctx, ref, *id)
			if err != nil {
				return err
			}
			if current != nil {
				if err := permission.Assert(ActionImport, SubjectState); err != nil {
					return err
				}
				version := current.Version
				stateVersion = &version
			}
		}
		_, runCount, err := st.Runs.List(ctx, store.RunListInput{StackRef: ref, Limit: 1})
		if err != nil {
			return err
		}
		if runCount > 0 {
			if err := permission.Assert(ActionApply, SubjectRuns); err != nil {
				return err
			}
		}
		deleted = &DeletedStack{Stack: stack, DeletedStateVersion: stateVersion}
		return st.Stacks.Delete(ctx, stack)
	})
	return deleted, err
}

// variableDeleteActions are the actions deleting the variables needs, in the order the TS service asserts them.
func variableDeleteActions(variables []*models.Variable) []string {
	var actions []string
	seen := map[string]bool{}
	for _, v := range variables {
		action := ActionDelete
		if v.Category() == models.VariableCategoryEnvironment {
			action = ActionManageEnvironment
		}
		if !seen[action] {
			seen[action] = true
			actions = append(actions, action)
		}
	}
	return actions
}

func (s *Service) LockStack(ctx context.Context, actor *auth.Identity, ref store.StackRef, reason string) (*models.Stack, error) {
	return s.changeUserLock(ctx, actor, ref, "Only a user can lock a stack", func(stack *models.Stack, userID string) error {
		return stack.LockByUser(userID, reason, s.deps.Now())
	})
}

func (s *Service) UnlockStack(ctx context.Context, actor *auth.Identity, ref store.StackRef) (*models.Stack, error) {
	return s.changeUserLock(ctx, actor, ref, "Only a user can unlock a stack", func(stack *models.Stack, userID string) error {
		return stack.UnlockByUser(userID)
	})
}

func (s *Service) changeUserLock(ctx context.Context, actor *auth.Identity, ref store.StackRef, notUser string, change func(*models.Stack, string) error) (*models.Stack, error) {
	permission, err := s.deps.Permission.IacPermission(ctx, actor, ref.ProjectID)
	if err != nil {
		return nil, err
	}
	if err := permission.Assert(ActionLock, SubjectState); err != nil {
		return nil, err
	}
	userID := userIDOf(actor)
	if userID == "" {
		return nil, errutil.BadRequest("%s", notUser)
	}
	var changed *models.Stack
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		stack, err := lockStack(ctx, &st, ref)
		if err != nil {
			return err
		}
		if err := change(stack, userID); err != nil {
			return err
		}
		changed = stack
		return st.Stacks.Save(ctx, stack)
	})
	return changed, err
}

// ForceUnlockStack frees the stack's lock whoever holds it. EndedRun is the run that held it and was ended with it.
func (s *Service) ForceUnlockStack(ctx context.Context, actor *auth.Identity, ref store.StackRef) (stack *models.Stack, endedRun *models.Run, err error) {
	permission, err := s.deps.Permission.IacPermission(ctx, actor, ref.ProjectID)
	if err != nil {
		return nil, nil, err
	}
	if err := permission.Assert(ActionForceUnlock, SubjectState); err != nil {
		return nil, nil, err
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		locked, err := lockStack(ctx, &st, ref)
		if err != nil {
			return err
		}
		now := s.deps.Now()
		runID, err := locked.ForceUnlock()
		if err != nil {
			return err
		}
		if err := st.Stacks.Save(ctx, locked); err != nil {
			return err
		}
		stack = locked
		if runID == nil {
			return nil
		}
		run, err := st.Runs.FindByID(ctx, ref, *runID)
		if err != nil || run == nil {
			return err
		}
		run.Fail("The stack was force-unlocked while this run held the lock", now)
		endedRun = run
		return endRun(ctx, &st, locked, run, now, false)
	})
	if err != nil {
		return nil, nil, err
	}
	if endedRun != nil {
		s.ReportRun(ctx, endedRun)
	}
	return stack, endedRun, nil
}

// visibleTo hides a custom engine's image and command from an actor who cannot read the settings.
func visibleTo(permission ProjectPermission, stack *models.Stack) *models.Stack {
	if permission.Can(ActionRead, SubjectSettings) {
		return stack
	}
	return stack.WithoutCustomEngine()
}

// assertCanReadStacks passes an actor who can read runs, state or variables: those are reached through their stack.
func (s *Service) assertCanReadStacks(ctx context.Context, actor *auth.Identity, projectID string) (ProjectPermission, error) {
	permission, err := s.deps.Permission.IacPermission(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if permission.Can(ActionRead, SubjectRuns) || permission.Can(ActionRead, SubjectState) || permission.Can(ActionRead, SubjectVariables) {
		return permission, nil
	}
	return permission, permission.Assert(ActionRead, SubjectSettings)
}

func (s *Service) assertCanEditSettings(ctx context.Context, actor *auth.Identity, projectID string) error {
	permission, err := s.deps.Permission.IacPermission(ctx, actor, projectID)
	if err != nil {
		return err
	}
	return permission.Assert(ActionEdit, SubjectSettings)
}

// findStackOnPrimary reads a stack that may have been created a moment ago, which a replica may not have yet.
func (s *Service) findStackOnPrimary(ctx context.Context, ref store.StackRef) (*models.Stack, error) {
	var stack *models.Stack
	err := s.primary(ctx, func(st store.Stores) error {
		var err error
		stack, err = st.Stacks.FindByID(ctx, ref)
		return err
	})
	return stack, err
}
