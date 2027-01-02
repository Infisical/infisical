package iacmanagementtest

import (
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/store"
	"github.com/infisical/api/internal/platform/errutil"
)

// Fixtures create the rows outside IaC that its tables reference: real rows for Postgres, fresh ids for the fake.
type Fixtures struct {
	NewProject       func(t *testing.T) (projectID, orgID string)
	NewGateway       func(t *testing.T, orgID string) string
	NewAppConnection func(t *testing.T, orgID string) string
	// MarkProjectDeleted schedules the project for deletion.
	MarkProjectDeleted func(t *testing.T, projectID string)
}

// FakeFixtures are the Fixtures for f.
func FakeFixtures(f *Fake) Fixtures {
	return Fixtures{
		NewProject:         func(*testing.T) (string, string) { return uuid.NewString(), uuid.NewString() },
		NewGateway:         func(*testing.T, string) string { return uuid.NewString() },
		NewAppConnection:   func(*testing.T, string) string { return uuid.NewString() },
		MarkProjectDeleted: func(_ *testing.T, projectID string) { f.MarkProjectDeleted(projectID) },
	}
}

// must is for calls the contract expects to succeed; a failure panics, which fails the test with its stack.
func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

func noErr(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func now() time.Time { return time.Now().UTC().Truncate(time.Millisecond) }

func ptr[T any](v T) *T { return &v }

func newStack(t *testing.T, s store.Stores, projectID, name string) *models.Stack {
	t.Helper()
	stack := must(models.NewStack(models.NewStackInput{ProjectID: projectID, Name: name, Now: now()}))
	noErr(t, s.Stacks.Insert(t.Context(), stack))
	return stack
}

func newRun(t *testing.T, s store.Stores, stack *models.Stack, trigger models.RunTrigger, at time.Time) *models.Run {
	t.Helper()
	in := models.NewRunInput{
		ProjectID: stack.ProjectID(), StackID: stack.ID(), Kind: models.RunKindPlanAndApply, Trigger: trigger,
		Branch: "main", CommitSha: "abc123", Settings: models.ExecutionSettings{Engine: models.EngineOpenTofu,
			EngineVersion: "1.10.6", WorkingDir: "."}, Now: at,
	}
	if trigger == models.RunTriggerPullRequest {
		in.PullRequestNumber = ptr(7)
		in.Kind = models.RunKindSpeculative
	}
	run := must(models.NewRun(in))
	noErr(t, s.Runs.Insert(t.Context(), run))
	return run
}

func isConflict(err error) bool {
	var e *errutil.Error
	return errors.As(err, &e) && e.Status == 409
}

// RunStoreContract is the behavior every implementation of store.Stores must have.
func RunStoreContract(t *testing.T, s store.Stores, fx Fixtures) {
	t.Helper()

	t.Run("project settings", func(t *testing.T) {
		ctx := t.Context()
		projectID, orgID := fx.NewProject(t)
		if got := must(s.ProjectSettings.FindByProjectID(ctx, projectID)); got != nil {
			t.Fatalf("settings before insert: %+v", got.Record())
		}
		settings := models.NewProjectSettings(projectID, orgID)
		noErr(t, s.ProjectSettings.Insert(ctx, settings))
		gatewayID := fx.NewGateway(t, orgID)
		noErr(t, settings.SetExecutor(models.Executor{GatewayID: &gatewayID}))
		noErr(t, s.ProjectSettings.Save(ctx, settings))

		got := must(s.ProjectSettings.FindByProjectID(ctx, projectID))
		if got == nil || got.Executor().GatewayID == nil || *got.Executor().GatewayID != gatewayID {
			t.Fatalf("saved executor not read back: %+v", got)
		}
		assigned := must(s.ProjectSettings.ListByExecutors(ctx, store.ExecutorGateway, []string{gatewayID, uuid.NewString()}))
		if len(assigned) != 1 || assigned[0].ProjectID != projectID || assigned[0].OrgID != orgID || assigned[0].ExecutorID != gatewayID {
			t.Fatalf("ListByExecutors = %+v", assigned)
		}
		if none := must(s.ProjectSettings.ListByExecutors(ctx, store.ExecutorGatewayPool, []string{gatewayID})); len(none) != 0 {
			t.Fatalf("pool lookup matched a gateway: %+v", none)
		}
	})

	t.Run("stacks", func(t *testing.T) {
		ctx := t.Context()
		projectID, _ := fx.NewProject(t)
		otherProject, _ := fx.NewProject(t)
		b := newStack(t, s, projectID, "beta")
		a := newStack(t, s, projectID, "alpha")

		if got := must(s.Stacks.FindByID(ctx, store.StackRef{ProjectID: otherProject, StackID: a.ID()})); got != nil {
			t.Fatal("a stack was found through another project")
		}
		listed := must(s.Stacks.ListByProjectID(ctx, projectID))
		if len(listed) != 2 || listed[0].ID() != a.ID() || listed[1].ID() != b.ID() {
			t.Fatalf("stacks not ordered by name: %v", listed)
		}
		if n := must(s.Stacks.CountByProjectID(ctx, projectID)); n != 2 {
			t.Fatalf("count = %d", n)
		}

		dup := must(models.NewStack(models.NewStackInput{ProjectID: projectID, Name: "alpha", Now: now()}))
		if err := s.Stacks.Insert(ctx, dup); !isConflict(err) {
			t.Fatalf("duplicate name: err = %v", err)
		}
		if n := must(s.Stacks.CountByProjectID(ctx, projectID)); n != 2 {
			t.Fatalf("a rejected insert changed the count to %d", n)
		}
		inOther := must(models.NewStack(models.NewStackInput{ProjectID: otherProject, Name: "alpha", Now: now()}))
		noErr(t, s.Stacks.Insert(ctx, inOther))

		run := newRun(t, s, a, models.RunTriggerManual, now())
		noErr(t, a.LockForRun(run.ID(), now()))
		must(a.AcquireEngineLock(run.ID(), "engine-lock", map[string]any{"Who": "tofu"}))
		noErr(t, s.Stacks.Save(ctx, a))
		got := must(s.Stacks.FindByID(ctx, store.StackRef{ProjectID: projectID, StackID: a.ID()}))
		rec := got.Record()
		if rec.LockedByRunID == nil || *rec.LockedByRunID != run.ID() || rec.LockID == nil || rec.LockedAt == nil {
			t.Fatalf("lock not saved: %+v", rec)
		}
		if rec.EngineLock == nil || rec.EngineLock.ID != "engine-lock" || rec.EngineLock.Info["Who"] != "tofu" {
			t.Fatalf("engine lock not saved: %+v", rec.EngineLock)
		}

		noErr(t, s.Stacks.Delete(ctx, a))
		if got := must(s.Stacks.FindByID(ctx, store.StackRef{ProjectID: projectID, StackID: a.ID()})); got != nil {
			t.Fatal("deleted stack still found")
		}
		if got := must(s.Runs.FindByID(ctx, store.StackRef{ProjectID: projectID, StackID: a.ID()}, run.ID())); got != nil {
			t.Fatal("deleting a stack kept its runs")
		}
	})

	t.Run("variables", func(t *testing.T) {
		ctx := t.Context()
		projectID, _ := fx.NewProject(t)
		stack := newStack(t, s, projectID, "vars")
		stackID := stack.ID()
		projectScope := store.VariableScope{ProjectID: projectID}
		stackScope := store.VariableScope{ProjectID: projectID, StackID: &stackID}
		add := func(stackID *string, key string, category models.VariableCategory, value string) *models.Variable {
			v := must(models.NewVariable(projectID, stackID, models.VariableAttributes{Key: key, Category: category},
				[]byte(value), now()))
			noErr(t, s.Variables.Insert(ctx, v))
			return v
		}
		pv := add(nil, "REGION", models.VariableCategoryEnvironment, "12345")
		add(nil, "region", models.VariableCategoryTerraform, "1")
		sv := add(&stackID, "REGION", models.VariableCategoryEnvironment, "123")

		if got := must(s.Variables.FindByID(ctx, stackScope, pv.ID())); got != nil {
			t.Fatal("a project variable was found in a stack's scope")
		}
		projectVars := must(s.Variables.ListByScope(ctx, projectScope))
		if len(projectVars) != 2 || projectVars[0].Category() != models.VariableCategoryEnvironment {
			t.Fatalf("project variables not ordered by category: %d", len(projectVars))
		}
		if all := must(s.Variables.ListForStack(ctx, store.StackRef{ProjectID: projectID, StackID: stackID})); len(all) != 3 {
			t.Fatalf("ListForStack = %d variables", len(all))
		}
		if n := must(s.Variables.CountByScope(ctx, stackScope)); n != 1 {
			t.Fatalf("stack count = %d", n)
		}
		if n := must(s.Variables.TotalValueBytesByScope(ctx, projectScope, "")); n != 6 {
			t.Fatalf("total bytes = %d", n)
		}
		if n := must(s.Variables.TotalValueBytesByScope(ctx, projectScope, pv.ID())); n != 1 {
			t.Fatalf("total bytes except one = %d", n)
		}

		dup := must(models.NewVariable(projectID, &stackID, models.VariableAttributes{Key: "REGION",
			Category: models.VariableCategoryEnvironment}, []byte("x"), now()))
		err := s.Variables.Insert(ctx, dup)
		if !isConflict(err) || err.Error() == "" {
			t.Fatalf("duplicate key: err = %v", err)
		}
		if n := must(s.Variables.CountByScope(ctx, stackScope)); n != 1 {
			t.Fatalf("a rejected insert changed the count to %d", n)
		}
		noErr(t, s.Variables.Delete(ctx, sv))
		if n := must(s.Variables.CountByScope(ctx, stackScope)); n != 0 {
			t.Fatalf("count after delete = %d", n)
		}
	})

	t.Run("runs", func(t *testing.T) {
		ctx := t.Context()
		projectID, _ := fx.NewProject(t)
		stack := newStack(t, s, projectID, "runs")
		ref := store.StackRef{ProjectID: projectID, StackID: stack.ID()}
		base := now().Add(-time.Hour)
		first := newRun(t, s, stack, models.RunTriggerManual, base)
		second := newRun(t, s, stack, models.RunTriggerPullRequest, base.Add(time.Minute))
		third := newRun(t, s, stack, models.RunTriggerVcsPush, base.Add(2*time.Minute))

		page, total := mustPage(t)(s.Runs.List(ctx, store.RunListInput{StackRef: ref, Limit: 2}))
		if total != 3 || len(page) != 2 || page[0].ID() != third.ID() || page[1].ID() != second.ID() {
			t.Fatalf("runs not newest first: total %d", total)
		}
		pending, total := mustPage(t)(s.Runs.List(ctx, store.RunListInput{StackRef: ref, Limit: 10,
			Statuses: []models.RunStatus{models.RunStatusErrored}}))
		if total != 0 || len(pending) != 0 {
			t.Fatalf("status filter matched %d", total)
		}
		if n := must(s.Runs.CountActive(ctx, stack.ID(), nil)); n != 3 {
			t.Fatalf("active = %d", n)
		}
		if n := must(s.Runs.CountActive(ctx, stack.ID(), ptr(true))); n != 1 {
			t.Fatalf("active pull-request runs = %d", n)
		}
		if n := must(s.Runs.CountActive(ctx, stack.ID(), ptr(false))); n != 2 {
			t.Fatalf("active other runs = %d", n)
		}
		if prs := must(s.Runs.ListActiveForPullRequest(ctx, stack.ID(), 7)); len(prs) != 1 || prs[0].ID() != second.ID() {
			t.Fatalf("active PR runs = %d", len(prs))
		}
		if got := must(s.Runs.FindActiveForCommit(ctx, stack.ID(), models.RunTriggerVcsPush, "abc123")); got == nil || got.ID() != third.ID() {
			t.Fatal("active run for commit not found")
		}
		if latest := must(s.Runs.ListLatestByProjectID(ctx, projectID)); len(latest) != 1 || latest[0].ID() != third.ID() {
			t.Fatal("latest run per stack not returned")
		}

		noErr(t, first.Cancel(now(), "test"))
		noErr(t, s.Runs.Save(ctx, first))
		got := must(s.Runs.FindByID(ctx, ref, first.ID()))
		if got.Status() != models.RunStatusCanceled || got.Record().FinishedAt == nil {
			t.Fatalf("saved status not read back: %s", got.Status())
		}

		if has := must(s.Runs.HasPlan(ctx, second.ID())); has {
			t.Fatal("a run without a plan has one")
		}
		if plan := must(s.Runs.FindPlan(ctx, second.ID())); plan != nil {
			t.Fatal("FindPlan returned a plan before one was saved")
		}
		noErr(t, s.Runs.SavePlan(ctx, second.ID(), store.RunPlan{EncryptedPlanFile: []byte("file"), EncryptedPlanReview: []byte("review")}))
		plan := must(s.Runs.FindPlan(ctx, second.ID()))
		if plan == nil || string(plan.EncryptedPlanFile) != "file" || string(plan.EncryptedPlanReview) != "review" {
			t.Fatalf("plan not read back: %+v", plan)
		}
		if review := must(s.Runs.FindPlanReview(ctx, second.ID())); string(review) != "review" {
			t.Fatalf("review = %q", review)
		}
	})

	t.Run("run jobs and logs", func(t *testing.T) {
		ctx := t.Context()
		projectID, orgID := fx.NewProject(t)
		gatewayID := fx.NewGateway(t, orgID)
		settings := models.NewProjectSettings(projectID, orgID)
		noErr(t, settings.SetExecutor(models.Executor{GatewayID: &gatewayID}))
		noErr(t, s.ProjectSettings.Insert(ctx, settings))
		stack := newStack(t, s, projectID, "jobs")
		base := now().Add(-time.Hour)
		run := newRun(t, s, stack, models.RunTriggerManual, base)
		speculativeRun := newRun(t, s, stack, models.RunTriggerPullRequest, base)
		speculative := models.NewRunJob(speculativeRun.ID(), projectID, stack.ID(), models.RunJobTypePlan, true, base)
		plan := models.NewRunJob(run.ID(), projectID, stack.ID(), models.RunJobTypePlan, false, base.Add(time.Second))
		noErr(t, s.RunJobs.Insert(ctx, speculative))
		noErr(t, s.RunJobs.Insert(ctx, plan))

		scope := store.ExecutorScope{GatewayID: gatewayID}
		claimable := must(s.RunJobs.FindClaimable(ctx, scope, 10))
		if len(claimable) != 2 || claimable[0].ID() != plan.ID() || claimable[1].ID() != speculative.ID() {
			t.Fatalf("claimable jobs not ordered speculative last: %d", len(claimable))
		}
		if none := must(s.RunJobs.FindClaimable(ctx, store.ExecutorScope{GatewayID: fx.NewGateway(t, orgID)}, 10)); len(none) != 0 {
			t.Fatal("another gateway may claim the project's jobs")
		}

		other := newRun(t, s, stack, models.RunTriggerManual, base)
		noErr(t, stack.LockForRun(other.ID(), now()))
		noErr(t, s.Stacks.Save(ctx, stack))
		held := must(s.RunJobs.FindClaimable(ctx, scope, 10))
		if len(held) != 1 || held[0].ID() != speculative.ID() {
			t.Fatalf("a locked stack let %d jobs through", len(held))
		}

		t0 := now()
		token := must(plan.Claim(gatewayID, t0))
		if token == "" {
			t.Fatal("empty token")
		}
		noErr(t, s.RunJobs.Save(ctx, plan))
		locked := must(s.RunJobs.FindByIDForUpdate(ctx, plan.ID()))
		if locked.Status() != models.RunJobStatusRunning {
			t.Fatalf("status = %s", locked.Status())
		}

		noErr(t, locked.RenewLease(t0.Add(time.Second)))
		locked.RequestCancel(t0.Add(time.Second))
		renewed := must(s.RunJobs.RenewLease(ctx, locked, t0.Add(time.Second)))
		if renewed == nil || renewed.Record().CancelRequestedAt == nil {
			t.Fatal("lease not renewed with the cancel request")
		}
		if n := must(s.Runs.CountActive(ctx, stack.ID(), ptr(true))); n != 1 {
			t.Fatalf("pull-request count = %d", n)
		}
		if late := must(s.RunJobs.RenewLease(ctx, locked, t0.Add(time.Hour))); late != nil {
			t.Fatal("an expired lease was renewed")
		}
		expired := must(s.RunJobs.FindWithExpiredLease(ctx, t0.Add(time.Hour), 10))
		if len(expired) != 1 || expired[0].ID() != plan.ID() {
			t.Fatalf("expired = %d", len(expired))
		}
		if jobs := must(s.RunJobs.ListByRunID(ctx, run.ID())); len(jobs) != 1 {
			t.Fatalf("jobs for run = %d", len(jobs))
		}

		noErr(t, s.RunLogs.Append(ctx, plan.ID(), []byte("one")))
		noErr(t, s.RunLogs.Append(ctx, plan.ID(), []byte("three")))
		noErr(t, s.RunLogs.Append(ctx, speculative.ID(), []byte("other run")))
		if n := must(s.RunLogs.SizeByJobID(ctx, plan.ID())); n != 8 {
			t.Fatalf("log size = %d", n)
		}
		chunks := must(s.RunLogs.ListByRunID(ctx, run.ID(), nil, 10))
		if len(chunks) != 2 || string(chunks[0].EncryptedChunk) != "one" {
			t.Fatalf("chunks = %d", len(chunks))
		}
		rest := must(s.RunLogs.ListByRunID(ctx, run.ID(), &chunks[0].ID, 10))
		if len(rest) != 1 || string(rest[0].EncryptedChunk) != "three" {
			t.Fatalf("chunks after the first = %d", len(rest))
		}

		fx.MarkProjectDeleted(t, projectID)
		if gone := must(s.RunJobs.FindClaimable(ctx, scope, 10)); len(gone) != 0 {
			t.Fatal("jobs of a project being deleted are claimable")
		}
	})

	t.Run("state versions", func(t *testing.T) {
		ctx := t.Context()
		projectID, _ := fx.NewProject(t)
		stack := newStack(t, s, projectID, "state")
		ref := store.StackRef{ProjectID: projectID, StackID: stack.ID()}
		if v := must(s.StateVersions.FindLatestVersionNumber(ctx, stack.ID())); v != 0 {
			t.Fatalf("latest of none = %d", v)
		}
		var last models.StateVersionRecord
		for i := range 3 {
			last = models.NewStateVersion(models.NewStateVersionInput{ProjectID: projectID, StackID: stack.ID(),
				PreviousVersion: i, Checksum: "sum", Lineage: "lineage", ResourceCount: i, SizeBytes: 10, Now: now()})
			noErr(t, s.StateVersions.Insert(ctx, &last, []byte("state"), []byte("summary")))
		}
		if v := must(s.StateVersions.FindLatestVersionNumber(ctx, stack.ID())); v != 3 {
			t.Fatalf("latest = %d", v)
		}
		page, total := mustVersions(t)(s.StateVersions.List(ctx, ref, 2, 0))
		if total != 3 || len(page) != 2 || page[0].Version != 3 || page[1].Version != 2 {
			t.Fatalf("versions not newest first: total %d", total)
		}
		got := must(s.StateVersions.FindByID(ctx, ref, last.ID))
		if got == nil || got.Version != 3 || got.ResourceCount != 2 {
			t.Fatalf("version not read back: %+v", got)
		}
		otherProject, _ := fx.NewProject(t)
		if got := must(s.StateVersions.FindByID(ctx, store.StackRef{ProjectID: otherProject, StackID: stack.ID()}, last.ID)); got != nil {
			t.Fatal("a version was found through another project")
		}
		if st := must(s.StateVersions.FindEncryptedState(ctx, last.ID)); string(st) != "state" {
			t.Fatalf("state = %q", st)
		}
		if sum := must(s.StateVersions.FindEncryptedSummary(ctx, page[1].ID)); string(sum) != "summary" {
			t.Fatalf("summary = %q", sum)
		}
	})

	t.Run("vcs connections", func(t *testing.T) {
		ctx := t.Context()
		projectID, orgID := fx.NewProject(t)
		otherProject, otherOrg := fx.NewProject(t)
		repo := "Acme/Infra-" + uuid.NewString()[:8]
		conn := must(models.NewVcsConnection(projectID, models.VcsSettings{AppConnectionID: fx.NewAppConnection(t, orgID),
			Repository: repo, Branch: "main"}))
		noErr(t, s.VcsConnections.Insert(ctx, conn))
		second := must(models.NewVcsConnection(otherProject, models.VcsSettings{
			AppConnectionID: fx.NewAppConnection(t, otherOrg), Repository: repo, Branch: "main"}))
		noErr(t, s.VcsConnections.Insert(ctx, second))

		found := must(s.VcsConnections.FindByRepository(ctx, toLower(repo)))
		if len(found) != 2 || found[0].ID() != conn.ID() {
			t.Fatalf("repository lookup is not case-insensitive and oldest first: %d", len(found))
		}
		if n := must(s.VcsConnections.CountByRepository(ctx, repo)); n != 2 {
			t.Fatalf("count = %d", n)
		}
		noErr(t, s.VcsConnections.Delete(ctx, second))
		got := must(s.VcsConnections.FindByProjectID(ctx, projectID))
		if got == nil || got.Record().Repository != repo {
			t.Fatal("connection not read back")
		}
		if n := must(s.VcsConnections.CountByRepository(ctx, repo)); n != 1 {
			t.Fatalf("count after delete = %d", n)
		}
	})
}

func toLower(s string) string {
	b := []byte(s)
	for i, c := range b {
		if c >= 'A' && c <= 'Z' {
			b[i] = c + 'a' - 'A'
		}
	}
	return string(b)
}

func mustPage(t *testing.T) func([]*models.Run, int, error) ([]*models.Run, int) {
	return func(runs []*models.Run, total int, err error) ([]*models.Run, int) {
		t.Helper()
		noErr(t, err)
		return runs, total
	}
}

func mustVersions(t *testing.T) func([]models.StateVersionRecord, int, error) ([]models.StateVersionRecord, int) {
	return func(v []models.StateVersionRecord, total int, err error) ([]models.StateVersionRecord, int) {
		t.Helper()
		noErr(t, err)
		return v, total
	}
}
