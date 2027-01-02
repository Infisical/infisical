package models

import (
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
)

// Engine runs a stack's configuration.
type Engine string

const (
	EngineOpenTofu  Engine = "opentofu"
	EngineTerraform Engine = "terraform"
	EngineCustom    Engine = "custom"
)

// Valid reports whether e is a known engine.
func (e Engine) Valid() bool {
	switch e {
	case EngineOpenTofu, EngineTerraform, EngineCustom:
		return true
	default:
		return false
	}
}

// DefaultVersion is the version a stack gets when it switches to e without naming one.
func (e Engine) DefaultVersion() string {
	switch e {
	case EngineOpenTofu:
		return "1.10.6"
	case EngineTerraform:
		return "1.5.7"
	case EngineCustom:
		return ""
	default:
		return ""
	}
}

const (
	maxWorkingDirectoryLength = 512
	maxLockReasonLength       = 512
	maxStackNameLength        = 64
	maxStackDescriptionLength = 512
	maxBranchLength           = 255
	maxTriggerPaths           = 50
	maxTriggerPathLength      = 512
)

var (
	engineVersionPattern  = regexp.MustCompile(`^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$`)
	stackNamePattern      = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`)
	// Starts with a letter or digit, so the executor can never read it as a container runtime option.
	imageReferencePattern = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._\-/:@]*$`)
	trailingGlob          = regexp.MustCompile(`/\*{1,2}$`)
)

// EngineLock is what the engine sends on its own LOCK call. Info is kept verbatim: it is returned to a second caller
// as the conflict body.
type EngineLock struct {
	ID    string
	RunID string
	Info  map[string]any
}

// LockKind says who holds a stack's lock.
type LockKind string

const (
	LockKindRun  LockKind = "run"
	LockKindUser LockKind = "user"
)

// StackLock is the current holder of a stack's lock.
type StackLock struct {
	Kind     LockKind
	LockID   string
	RunID    string
	UserID   string
	Reason   string
	LockedAt time.Time
}

// StackRecord is a stack as stored.
type StackRecord struct {
	ID             string
	ProjectID      string
	Name           string
	Description    string
	Engine         Engine
	EngineVersion  string
	CustomImage    *string
	CustomCommand  *string
	WorkingDir     string
	AutoApply      bool
	// Nil tracks the branch of the project's repository connection.
	Branch                *string
	TriggerPaths          []string
	CurrentStateVersionID *string
	LockID                *string
	LockedByRunID         *string
	LockedByUserID        *string
	LockReason            *string
	LockedAt              *time.Time
	EngineLock            *EngineLock
	CreatedAt             time.Time
}

// ExecutionSettings is how a stack's runs execute. A run copies them when it is queued.
type ExecutionSettings struct {
	Engine        Engine
	EngineVersion string
	CustomImage   *string
	CustomCommand *string
	WorkingDir    string
	AutoApply     bool
}

// SettingsChange names the execution settings to change; nil fields keep their value.
type SettingsChange struct {
	Engine        *Engine
	EngineVersion *string
	CustomImage   **string
	CustomCommand **string
	WorkingDir    *string
	AutoApply     *bool
}

// SourceChange names the source settings to change; nil fields keep their value. Branch set to a pointer to nil
// (or to an empty string) goes back to tracking the project's branch.
type SourceChange struct {
	Branch       **string
	TriggerPaths *[]string
}

// Stack is one piece of infrastructure in a project: its own configuration directory and branch, its own state,
// runs and variables, and the lock that decides who may change that state.
//
// The lock has one holder at a time, a run or a user. A run takes it when its plan job is claimed and keeps it until
// the run ends, through the wait for confirmation, so the plan that gets applied is the plan that was reviewed.
type Stack struct {
	rec StackRecord
}

// NewStackInput is what creating a stack needs.
type NewStackInput struct {
	ProjectID   string
	Name        string
	Description string
	Settings    *SettingsChange
	Source      *SourceChange
	Now         time.Time
}

// NewStack validates in and returns a stack that has not been stored yet.
func NewStack(in NewStackInput) (*Stack, error) {
	name, err := normalizeStackName(in.Name)
	if err != nil {
		return nil, err
	}
	description, err := normalizeStackDescription(in.Description)
	if err != nil {
		return nil, err
	}
	s := &Stack{rec: StackRecord{
		ID: uuid.NewString(), ProjectID: in.ProjectID, Name: name, Description: description,
		Engine: EngineOpenTofu, EngineVersion: EngineOpenTofu.DefaultVersion(), TriggerPaths: []string{},
		CreatedAt: in.Now,
	}}
	switch {
	case in.Settings != nil:
		source := SourceChange{}
		if in.Source != nil {
			source = *in.Source
		}
		if err := s.Configure(*in.Settings, source); err != nil {
			return nil, err
		}
	case in.Source != nil:
		if err := s.SetSource(*in.Source); err != nil {
			return nil, err
		}
	}
	return s, nil
}

// RestoreStack rebuilds a stack from stored data without validating it. Only stores call it.
func RestoreStack(rec StackRecord) *Stack {
	if rec.TriggerPaths == nil {
		rec.TriggerPaths = []string{}
	}
	return &Stack{rec: rec}
}

// Record returns the stack as stores and handlers read it.
func (s *Stack) Record() StackRecord {
	rec := s.rec
	rec.TriggerPaths = slices.Clone(s.rec.TriggerPaths)
	return rec
}

func (s *Stack) ID() string        { return s.rec.ID }
func (s *Stack) ProjectID() string { return s.rec.ProjectID }
func (s *Stack) Name() string      { return s.rec.Name }

// CurrentStateVersionID is the state the stack's next run starts from; nil before any state was written.
func (s *Stack) CurrentStateVersionID() *string { return s.rec.CurrentStateVersionID }

// EngineLock is the lock the engine took through the state backend, nil when none.
func (s *Stack) EngineLock() *EngineLock { return s.rec.EngineLock }

// ExecutionSettings returns how the stack's runs execute.
func (s *Stack) ExecutionSettings() ExecutionSettings {
	return ExecutionSettings{
		Engine: s.rec.Engine, EngineVersion: s.rec.EngineVersion, CustomImage: s.rec.CustomImage,
		CustomCommand: s.rec.CustomCommand, WorkingDir: s.rec.WorkingDir, AutoApply: s.rec.AutoApply,
	}
}

// Lock returns the current holder of the stack's lock, nil when unlocked.
func (s *Stack) Lock() *StackLock {
	r := s.rec
	if r.LockID == nil || r.LockedAt == nil {
		return nil
	}
	if r.LockedByRunID != nil {
		return &StackLock{Kind: LockKindRun, LockID: *r.LockID, RunID: *r.LockedByRunID, LockedAt: *r.LockedAt}
	}
	if r.LockedByUserID != nil {
		reason := ""
		if r.LockReason != nil {
			reason = *r.LockReason
		}
		return &StackLock{Kind: LockKindUser, LockID: *r.LockID, UserID: *r.LockedByUserID, Reason: reason, LockedAt: *r.LockedAt}
	}
	return nil
}

// Configure changes the execution settings and, with them, the source. Watched paths saved with the settings are
// read against the new working directory, not the one being replaced.
func (s *Stack) Configure(in SettingsChange, source SourceChange) error {
	next := s.ExecutionSettings()
	if in.Engine != nil {
		next.Engine = *in.Engine
	}
	if in.EngineVersion != nil {
		next.EngineVersion = *in.EngineVersion
	}
	if in.CustomImage != nil {
		next.CustomImage = *in.CustomImage
	}
	if in.CustomCommand != nil {
		next.CustomCommand = *in.CustomCommand
	}
	if in.WorkingDir != nil {
		next.WorkingDir = *in.WorkingDir
	}
	if in.AutoApply != nil {
		next.AutoApply = *in.AutoApply
	}
	if !next.Engine.Valid() {
		return ruleViolation("Unknown engine '%s'", next.Engine)
	}

	if next.Engine == EngineCustom {
		image := strings.TrimSpace(deref(next.CustomImage))
		command := strings.TrimSpace(deref(next.CustomCommand))
		if image == "" {
			return ruleViolation("A custom engine needs a container image")
		}
		if command == "" {
			return ruleViolation("A custom engine needs a command to run")
		}
		if !imageReferencePattern.MatchString(image) {
			return ruleViolation("'%s' is not a container image reference like registry.example.com/team/image:tag", image)
		}
		next.CustomImage, next.CustomCommand, next.EngineVersion = &image, &command, ""
	} else {
		// Switching engine without naming a version takes that engine's default, never the other engine's version.
		if in.Engine != nil && *in.Engine != s.rec.Engine && in.EngineVersion == nil {
			next.EngineVersion = next.Engine.DefaultVersion()
		}
		if !engineVersionPattern.MatchString(next.EngineVersion) {
			return ruleViolation("Engine version '%s' is not a version number like 1.10.6", next.EngineVersion)
		}
		next.CustomImage, next.CustomCommand = nil, nil
	}

	dir, err := normalizeWorkingDirectory(next.WorkingDir)
	if err != nil {
		return err
	}
	next.WorkingDir = dir
	watched := watchedDirectory(dir)
	var triggerPaths []string
	if source.TriggerPaths == nil {
		if triggerPaths, err = s.triggerPathsFollowing(watched); err != nil {
			return err
		}
	} else if triggerPaths, err = normalizeTriggerPaths(*source.TriggerPaths, watched); err != nil {
		return err
	}
	branch := s.rec.Branch
	if source.Branch != nil {
		if branch, err = normalizeBranch(*source.Branch); err != nil {
			return err
		}
	}
	s.rec.Engine, s.rec.EngineVersion = next.Engine, next.EngineVersion
	s.rec.CustomImage, s.rec.CustomCommand = next.CustomImage, next.CustomCommand
	s.rec.WorkingDir, s.rec.AutoApply = next.WorkingDir, next.AutoApply
	s.rec.Branch, s.rec.TriggerPaths = branch, triggerPaths
	return nil
}

// triggerPathsFollowing moves the watched paths with the working directory. A stack given its first one starts
// watching it instead of every change: in a repository that holds many stacks, a run for each of them on every push
// is never what was meant. A stack that already had a directory and runs on any change was left that way on
// purpose, so it stays.
func (s *Stack) triggerPathsFollowing(workingDir string) ([]string, error) {
	current := s.rec.TriggerPaths
	previous := watchedDirectory(s.rec.WorkingDir)
	if workingDir == previous {
		return slices.Clone(current), nil
	}
	if len(current) == 0 {
		if previous != "" {
			return []string{}, nil
		}
		return []string{workingDir}, nil
	}
	// Paths saved before trailing slashes were dropped can still carry one.
	var others []string
	for _, p := range current {
		if strings.TrimRight(p, "/") != previous {
			others = append(others, p)
		}
	}
	// With nothing else watched, an empty list would mean "any change", so the new directory is the list.
	if len(others) == 0 {
		others = []string{workingDir}
	}
	return normalizeTriggerPaths(others, workingDir)
}

// Describe renames or redescribes the stack; nil fields keep their value.
func (s *Stack) Describe(name, description *string) error {
	if name != nil {
		n, err := normalizeStackName(*name)
		if err != nil {
			return err
		}
		s.rec.Name = n
	}
	if description != nil {
		d, err := normalizeStackDescription(*description)
		if err != nil {
			return err
		}
		s.rec.Description = d
	}
	return nil
}

// SetSource changes which branch and paths start the stack's runs.
func (s *Stack) SetSource(in SourceChange) error {
	if in.Branch != nil {
		branch, err := normalizeBranch(*in.Branch)
		if err != nil {
			return err
		}
		s.rec.Branch = branch
	}
	if in.TriggerPaths != nil {
		paths, err := normalizeTriggerPaths(*in.TriggerPaths, watchedDirectory(s.rec.WorkingDir))
		if err != nil {
			return err
		}
		s.rec.TriggerPaths = paths
	}
	return nil
}

// TrackedBranch is the branch whose pushes apply to this stack and whose pull requests it plans.
func (s *Stack) TrackedBranch(projectBranch string) string {
	if s.rec.Branch != nil {
		return *s.rec.Branch
	}
	return projectBranch
}

// WatchesEverything reports whether any change starts a run.
func (s *Stack) WatchesEverything() bool { return len(s.rec.TriggerPaths) == 0 }

// Watches reports whether a change to changedPaths starts a run. changedPaths is nil when the provider could not
// list them (a push with too many commits), which runs.
func (s *Stack) Watches(changedPaths []string) bool {
	if len(s.rec.TriggerPaths) == 0 || changedPaths == nil {
		return true
	}
	for _, file := range changedPaths {
		for _, p := range s.rec.TriggerPaths {
			if isUnder(file, p) {
				return true
			}
		}
	}
	return false
}

// AssertDeletable refuses deleting the stack while anything could still be writing its state.
func (s *Stack) AssertDeletable() error {
	lock := s.Lock()
	if lock == nil {
		return nil
	}
	if lock.Kind == LockKindRun {
		return stateConflict("A run is in progress in this stack. Wait for it to finish, or cancel or discard it, before deleting the stack.")
	}
	return stateConflict("The stack is locked. Unlock it before deleting it.")
}

// IsHeldByRun reports whether runID holds the stack's lock.
func (s *Stack) IsHeldByRun(runID string) bool {
	return s.rec.LockedByRunID != nil && *s.rec.LockedByRunID == runID
}

// CanBeLockedByRun reports whether runID may start: nobody holds the lock, or it already does (its apply after its
// own plan).
func (s *Stack) CanBeLockedByRun(runID string) bool {
	return s.Lock() == nil || s.IsHeldByRun(runID)
}

// LockForRun gives the lock to runID.
func (s *Stack) LockForRun(runID string, now time.Time) error {
	if s.IsHeldByRun(runID) {
		return nil
	}
	if err := s.assertUnlocked(); err != nil {
		return err
	}
	s.setLock(&runID, nil, nil, now)
	return nil
}

// LockByUser gives the lock to userID, keeping runs out until they unlock it.
func (s *Stack) LockByUser(userID, reason string, now time.Time) error {
	if err := s.assertUnlocked(); err != nil {
		return err
	}
	trimmed := strings.TrimSpace(reason)
	if len([]rune(trimmed)) > maxLockReasonLength {
		return ruleViolation("Lock reason cannot be longer than %d characters", maxLockReasonLength)
	}
	s.setLock(nil, &userID, &trimmed, now)
	return nil
}

// UnlockByUser releases a lock the same user took. A run's lock is never released this way: it ends with the run,
// or by ForceUnlock, which is also how someone else's lock is removed.
func (s *Stack) UnlockByUser(userID string) error {
	lock := s.Lock()
	if lock == nil {
		return stateConflict("The stack is not locked")
	}
	if lock.Kind == LockKindRun {
		return stateConflict("The stack is locked by a run. Cancel or discard that run, or force-unlock the stack.")
	}
	if lock.UserID != userID {
		return stateConflict("The stack was locked by someone else. Ask them to unlock it, or have an admin force-unlock it.")
	}
	s.clearLock()
	return nil
}

// ReleaseRun gives the lock back when runID holds it. It returns false when it does not, so a run that was
// force-unlocked cannot release its successor's lock.
func (s *Stack) ReleaseRun(runID string) bool {
	if !s.IsHeldByRun(runID) {
		return false
	}
	s.clearLock()
	return true
}

// ForceUnlock removes any lock. It returns the run that lost the lock, which the caller must end: a run without the
// lock may not write state.
func (s *Stack) ForceUnlock() (endedRunID *string, err error) {
	lock := s.Lock()
	if lock == nil {
		return nil, stateConflict("The stack is not locked")
	}
	s.clearLock()
	if lock.Kind == LockKindRun {
		return &lock.RunID, nil
	}
	return nil, nil
}

// AssertHeldByRun refuses a state change from a run that no longer holds the lock.
func (s *Stack) AssertHeldByRun(runID string) error {
	if !s.IsHeldByRun(runID) {
		return stateConflict("This run no longer holds the stack's lock, so it cannot change the stack's state")
	}
	return nil
}

// AcquireEngineLock is the engine's LOCK call. It returns the lock already in place when it belongs to someone else.
func (s *Stack) AcquireEngineLock(runID, id string, info map[string]any) (*EngineLock, error) {
	if err := s.AssertHeldByRun(runID); err != nil {
		return nil, err
	}
	if current := s.rec.EngineLock; current != nil && current.ID != id {
		return current, nil
	}
	s.rec.EngineLock = &EngineLock{ID: id, RunID: runID, Info: info}
	return nil, nil
}

// ReleaseEngineLock is the engine's UNLOCK call.
func (s *Stack) ReleaseEngineLock(runID string) {
	if s.rec.EngineLock != nil && s.rec.EngineLock.RunID == runID {
		s.rec.EngineLock = nil
	}
}

// RecordStateFromRun is the only way the state pointer moves forward from a run. engineLockID is what the engine
// sent with the write.
func (s *Stack) RecordStateFromRun(runID, stateVersionID string, engineLockID *string) error {
	if err := s.AssertHeldByRun(runID); err != nil {
		return err
	}
	if current := s.rec.EngineLock; current != nil && (engineLockID == nil || *engineLockID != current.ID) {
		return stateConflict("The state write does not carry the current engine lock ID")
	}
	s.rec.CurrentStateVersionID = &stateVersionID
	return nil
}

// RecordImportedState is the only way the state pointer moves outside a run. Whoever locked the stack by hand may
// still import, which is how a migration keeps runs out while the state is replaced.
func (s *Stack) RecordImportedState(userID *string, stateVersionID string) error {
	lock := s.Lock()
	if lock != nil && lock.Kind == LockKindRun {
		return stateConflict("A run is in progress. Wait for it to finish, or cancel or discard it, before importing state.")
	}
	if lock != nil && (userID == nil || lock.UserID != *userID) {
		return stateConflict("The stack was locked by someone else. Ask them to unlock it before importing state.")
	}
	s.rec.CurrentStateVersionID = &stateVersionID
	return nil
}

// WithoutCustomEngine is what a reader who may not read the settings sees: a custom image and command can name
// private registries and carry arguments that only the settings were meant to show.
func (s *Stack) WithoutCustomEngine() *Stack {
	rec := s.Record()
	rec.CustomImage, rec.CustomCommand = nil, nil
	return &Stack{rec: rec}
}

func (s *Stack) assertUnlocked() error {
	lock := s.Lock()
	if lock == nil {
		return nil
	}
	if lock.Kind == LockKindRun {
		return stateConflict("The stack is locked by a run that has not finished")
	}
	return stateConflict("The stack is locked by a user. Unlock it before starting a run.")
}

func (s *Stack) setLock(runID, userID, reason *string, now time.Time) {
	lockID := uuid.NewString()
	s.rec.LockID, s.rec.LockedByRunID, s.rec.LockedByUserID, s.rec.LockReason = &lockID, runID, userID, reason
	s.rec.LockedAt, s.rec.EngineLock = &now, nil
}

func (s *Stack) clearLock() {
	s.rec.LockID, s.rec.LockedByRunID, s.rec.LockedByUserID, s.rec.LockReason = nil, nil, nil, nil
	s.rec.LockedAt, s.rec.EngineLock = nil, nil
}

func normalizeWorkingDirectory(value string) (string, error) {
	trimmed := strings.Trim(strings.TrimSpace(value), "/")
	if len([]rune(trimmed)) > maxWorkingDirectoryLength {
		return "", ruleViolation("Working directory cannot be longer than %d characters", maxWorkingDirectoryLength)
	}
	if slices.Contains(strings.Split(trimmed, "/"), "..") {
		return "", ruleViolation("Working directory cannot contain '..'")
	}
	return trimmed, nil
}

func normalizeStackName(value string) (string, error) {
	name := strings.TrimSpace(value)
	if !stackNamePattern.MatchString(name) {
		shown := []rune(name)
		if len(shown) > maxStackNameLength {
			shown = shown[:maxStackNameLength]
		}
		return "", ruleViolation("'%s' is not a valid stack name. Use 1 to %d letters, digits, hyphens and underscores, starting with a letter or digit.", string(shown), maxStackNameLength)
	}
	return name, nil
}

func normalizeStackDescription(value string) (string, error) {
	description := strings.TrimSpace(value)
	if len([]rune(description)) > maxStackDescriptionLength {
		return "", ruleViolation("Stack description cannot be longer than %d characters", maxStackDescriptionLength)
	}
	return description, nil
}

func normalizeBranch(value *string) (*string, error) {
	branch := strings.TrimSpace(deref(value))
	if len([]rune(branch)) > maxBranchLength {
		return nil, ruleViolation("A branch name cannot be longer than %d characters", maxBranchLength)
	}
	if branch == "" {
		return nil, nil
	}
	return &branch, nil
}

// watchedDirectory is the working directory as changed files name it: they are listed from the repository root, so
// `./envs/prod` is watched as `envs/prod`.
func watchedDirectory(workingDir string) string {
	var kept []string
	for _, segment := range strings.Split(workingDir, "/") {
		if segment != "" && segment != "." {
			kept = append(kept, segment)
		}
	}
	return strings.Join(kept, "/")
}

// normalizeTriggerPaths always adds the stack's own working directory to a non-empty list: a change to its
// configuration that starts no run is the one mistake a watched path must not allow. A stack at the repository root
// has no directory to add.
func normalizeTriggerPaths(paths []string, workingDir string) ([]string, error) {
	var given []string
	for _, p := range paths {
		p = strings.TrimLeft(strings.TrimSpace(p), "/")
		// `modules/**` is how other tools spell "everything under modules", so it is read as that prefix.
		p = trailingGlob.ReplaceAllString(p, "")
		p = strings.TrimRight(p, "/")
		if p != "" {
			given = append(given, p)
		}
	}
	candidates := given
	if len(given) > 0 && workingDir != "" {
		candidates = append([]string{workingDir}, given...)
	}
	triggerPaths := []string{}
	for _, p := range candidates {
		if !slices.Contains(triggerPaths, p) {
			triggerPaths = append(triggerPaths, p)
		}
	}
	for _, p := range triggerPaths {
		if strings.ContainsAny(p, "*?") {
			return nil, ruleViolation("'%s' is a pattern. A trigger path is a file or a directory, such as modules/network, and matches everything under it.", p)
		}
	}
	if len(triggerPaths) > maxTriggerPaths {
		return nil, ruleViolation("At most %d trigger paths are allowed", maxTriggerPaths)
	}
	for _, p := range triggerPaths {
		if len([]rune(p)) > maxTriggerPathLength {
			return nil, ruleViolation("A trigger path cannot be longer than %d characters", maxTriggerPathLength)
		}
	}
	return triggerPaths, nil
}

// isUnder matches a file against a trigger path, which is a directory prefix (`modules/network`) or a file. No
// globs: a prefix covers what teams ask for and cannot be written in a way that silently matches nothing.
func isUnder(file, triggerPath string) bool {
	prefix := strings.TrimRight(triggerPath, "/")
	return file == prefix || strings.HasPrefix(file, prefix+"/")
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}
