package models

import (
	"bytes"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
)

type RootKeyEncryptionStrategy string

const (
	RootKeyEncryptionStrategySoftware RootKeyEncryptionStrategy = "SOFTWARE"
	RootKeyEncryptionStrategyHSM      RootKeyEncryptionStrategy = "HSM"
)

const (
	maxKekNameLength = 64
	day              = 24 * time.Hour
	// A staged key nobody deployed for this long is treated as abandoned.
	abandonedRotationMaxAge = 30 * day
	// An instance that resolved the retained key this recently may still be running on it.
	stragglerEvidenceWindow = time.Hour

	logUnsafeTextMessage = "Value cannot contain control, escape, bidirectional or zero-width characters"
	hsmRotationRefused   = "This instance wraps its root key with an HSM, so there is no environment variable to rotate. Rotate the key on the HSM itself, or switch the encryption strategy to software first."
)

// RootConfigID is the fixed ID of the active kms_root_config row. Staged and
// retained rows carry random IDs.
var RootConfigID = uuid.Nil

// RootKeyConfig is one kms_root_config row: the root key wrapped by an
// instance encryption key (or the HSM), plus its place in a rotation.
type RootKeyConfig struct {
	ID               uuid.UUID
	EncryptedRootKey []byte
	Strategy         *RootKeyEncryptionStrategy
	KekLabel         *string
	KekName          *string
	ActivatedAt      *time.Time
	SupersededAt     *time.Time
	LastResolvedAt   *time.Time
	CreatedAt        time.Time
	UpdatedAt        time.Time
}

func containsLogUnsafeCharacters(value string) bool {
	if !utf8.ValidString(value) {
		return true
	}
	for _, r := range value {
		switch {
		case r == 0x200C || r == 0x200D:
		case unicode.Is(unicode.Cf, r),
			r <= 0x1f, r >= 0x7f && r <= 0x9f,
			r == 0x2028, r == 0x2029,
			r >= 0xE0000 && r <= 0xE007F:
			return true
		}
	}
	return false
}

// NormalizeKekName trims an operator's name for a key; blank means none.
func NormalizeKekName(name *string) (*string, error) {
	if name == nil {
		return nil, nil
	}
	trimmed := strings.TrimSpace(*name)
	if trimmed == "" {
		return nil, nil
	}
	if utf16Length(trimmed) > maxKekNameLength {
		return nil, ruleViolation("Encryption key name must be %d characters or fewer.", maxKekNameLength)
	}
	if containsLogUnsafeCharacters(trimmed) {
		return nil, ruleViolation(logUnsafeTextMessage)
	}
	return &trimmed, nil
}

// utf16Length matches a JavaScript string's length.
func utf16Length(s string) int {
	n := 0
	for _, r := range s {
		if r > 0xFFFF {
			n += 2
		} else {
			n++
		}
	}
	return n
}

// BootstrapRootKeyConfig is the first active row of an instance.
// withRotationState is false while pods of a release without the rotation
// columns may still be running.
func BootstrapRootKeyConfig(encryptedRootKey []byte, strategy RootKeyEncryptionStrategy, withRotationState bool, kekLabel *string) *RootKeyConfig {
	now := time.Now()
	config := &RootKeyConfig{ID: RootConfigID, EncryptedRootKey: encryptedRootKey, Strategy: &strategy, CreatedAt: now, UpdatedAt: now}
	if withRotationState {
		config.ActivatedAt = &now
		if strategy == RootKeyEncryptionStrategySoftware {
			config.KekLabel = kekLabel
		}
	}
	return config
}

// StageRootKeyConfig is the root key wrapped by the key an operator is about to deploy.
func StageRootKeyConfig(encryptedRootKey []byte, kekLabel string, kekName *string) (*RootKeyConfig, error) {
	name, err := NormalizeKekName(kekName)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	strategy := RootKeyEncryptionStrategySoftware
	return &RootKeyConfig{ID: uuid.New(), EncryptedRootKey: encryptedRootKey, Strategy: &strategy, KekLabel: &kekLabel, KekName: name, CreatedAt: now, UpdatedAt: now}, nil
}

func (c *RootKeyConfig) IsActive() bool   { return c.ID == RootConfigID }
func (c *RootKeyConfig) IsStaged() bool   { return !c.IsActive() && c.ActivatedAt == nil }
func (c *RootKeyConfig) IsRetained() bool { return !c.IsActive() && c.SupersededAt != nil }

// RemovalEligibleAt is when a retained key may be dropped: retentionDays after
// it was superseded or last used to boot an instance, whichever is later.
func (c *RootKeyConfig) RemovalEligibleAt(retentionDays int) *time.Time {
	if c.SupersededAt == nil {
		return nil
	}
	latest := *c.SupersededAt
	if c.LastResolvedAt != nil && c.LastResolvedAt.After(latest) {
		latest = *c.LastResolvedAt
	}
	eligible := latest.Add(time.Duration(retentionDays) * day)
	return &eligible
}

func (c *RootKeyConfig) IsRemovalDue(now time.Time, retentionDays int) bool {
	eligible := c.RemovalEligibleAt(retentionDays)
	return eligible != nil && !eligible.After(now)
}

func (c *RootKeyConfig) IsAbandoned(now time.Time) bool {
	return c.IsStaged() && now.Sub(c.CreatedAt) >= abandonedRotationMaxAge
}

func (c *RootKeyConfig) AssertRotatable() error {
	if c.Strategy != nil && *c.Strategy == RootKeyEncryptionStrategyHSM {
		return ruleViolation(hsmRotationRefused)
	}
	return nil
}

// AssertNamed refuses to discard or remove a key other than the one the operator named.
func (c *RootKeyConfig) AssertNamed(label string) error {
	if c.KekLabel != nil && *c.KekLabel == label {
		return nil
	}
	hasLabel := c.KekLabel != nil && *c.KekLabel != ""
	if c.IsStaged() {
		if hasLabel {
			return stateConflict("The staged encryption key is '%s', not '%s'. Someone else staged a key after you loaded this page. Re-read the current state before discarding.", *c.KekLabel, label)
		}
		return stateConflict("The staged encryption key carries no label to match against, so it cannot be named. Restart the instance to record one, then retry.")
	}
	if hasLabel {
		return stateConflict("The previous encryption key is '%s', not '%s'. Another rotation has taken effect since you loaded this page. Re-read the current state before removing it.", *c.KekLabel, label)
	}
	return stateConflict("The previous encryption key carries no label to match against, so it cannot be named. Restart the instance to record one, then retry.")
}

// AssertRemovable reports whether removal was forced past evidence of an
// instance still running on this key.
func (c *RootKeyConfig) AssertRemovable(now time.Time, force bool) (bool, error) {
	if c.LastResolvedAt == nil || now.Sub(*c.LastResolvedAt) >= stragglerEvidenceWindow {
		return false, nil
	}
	if !force {
		return false, ruleViolation("An instance started on the previous encryption key at %s and may still be running. It would fail to restart if the key were removed now. Roll that instance onto the current key first, or retry with force=true to remove the key anyway.", c.LastResolvedAt.UTC().Format("2006-01-02T15:04:05.000Z"))
	}
	return true, nil
}

func (c *RootKeyConfig) AssertWrittenWith(currentKekLabel *string) error {
	if c.Strategy == nil || *c.Strategy != RootKeyEncryptionStrategySoftware {
		return nil
	}
	if c.KekLabel != nil && *c.KekLabel != "" && currentKekLabel != nil && *currentKekLabel != "" && *c.KekLabel != *currentKekLabel {
		return ruleViolation("This instance is running with encryption key label '%s', but the active root key was written with '%s'. Restart it with the current encryption key before changing the root key encryption strategy.", *currentKekLabel, *c.KekLabel)
	}
	return nil
}

func (c *RootKeyConfig) AssertWrappedAs(encryptedRootKey []byte) error {
	if !bytes.Equal(c.EncryptedRootKey, encryptedRootKey) {
		return stateConflict("The active root key changed while this request was in flight, so the encryption strategy was left unchanged. Retry the change.")
	}
	return nil
}

func (c *RootKeyConfig) Rename(name *string) error {
	normalized, err := NormalizeKekName(name)
	if err != nil {
		return err
	}
	c.KekName = normalized
	return nil
}

// Rewrap replaces the wrapping. Label and name describe an env key, so an HSM wrapping has neither.
func (c *RootKeyConfig) Rewrap(encryptedRootKey []byte, strategy RootKeyEncryptionStrategy, currentKekLabel, currentKekName *string) {
	c.EncryptedRootKey = encryptedRootKey
	c.Strategy = &strategy
	c.KekLabel, c.KekName = nil, nil
	if strategy == RootKeyEncryptionStrategySoftware {
		c.KekLabel, c.KekName = currentKekLabel, currentKekName
	}
}

// LabelWith records the label of a row written before labels existed.
func (c *RootKeyConfig) LabelWith(kekLabel *string) bool {
	if (c.KekLabel != nil && *c.KekLabel != "") || kekLabel == nil || *kekLabel == "" {
		return false
	}
	c.KekLabel = kekLabel
	return true
}

func (c *RootKeyConfig) RecordResolution(now time.Time) bool {
	if c.SupersededAt == nil {
		return false
	}
	c.LastResolvedAt = &now
	return true
}

func (c *RootKeyConfig) retainedCopy(now time.Time) *RootKeyConfig {
	activatedAt := c.CreatedAt
	if c.ActivatedAt != nil {
		activatedAt = *c.ActivatedAt
	}
	return &RootKeyConfig{
		ID: uuid.New(), EncryptedRootKey: c.EncryptedRootKey, Strategy: c.Strategy, KekLabel: c.KekLabel, KekName: c.KekName,
		ActivatedAt: &activatedAt, SupersededAt: &now, CreatedAt: now, UpdatedAt: now,
	}
}

// Promote makes the staged wrapping the active one and returns the previous
// wrapping as a retained row, so instances still on the old env key can boot.
func (c *RootKeyConfig) Promote(staged *RootKeyConfig, fallbackKekLabel *string, now time.Time) (*RootKeyConfig, error) {
	if !c.IsActive() {
		return nil, ruleViolation("Only the active root key config can be replaced by a staged key.")
	}
	if !staged.IsStaged() {
		return nil, ruleViolation("Only a staged root key config can be promoted.")
	}
	retained := c.retainedCopy(now)
	c.EncryptedRootKey = staged.EncryptedRootKey
	c.Strategy = staged.Strategy
	if c.Strategy == nil {
		software := RootKeyEncryptionStrategySoftware
		c.Strategy = &software
	}
	c.KekLabel = staged.KekLabel
	if c.KekLabel == nil {
		c.KekLabel = fallbackKekLabel
	}
	c.KekName = staged.KekName
	c.ActivatedAt = &now
	c.SupersededAt = nil
	return retained, nil
}

func (c *RootKeyConfig) Clone() *RootKeyConfig {
	clone := *c
	clone.EncryptedRootKey = bytes.Clone(c.EncryptedRootKey)
	return &clone
}

const (
	rotationInProgress = "An encryption key rotation is still in progress. Complete or discard it before changing the root key encryption strategy."
	alreadyStaged      = "A key is already staged. Deploy that key, discard it, or retry with replaceStaged=true to replace it."
)

// RootKeyRing is every kms_root_config row: the active wrapping, at most one
// staged, and the retained ones.
type RootKeyRing struct {
	configs []*RootKeyConfig
}

func NewRootKeyRing(configs []*RootKeyConfig) *RootKeyRing {
	return &RootKeyRing{configs: append([]*RootKeyConfig(nil), configs...)}
}

func (r *RootKeyRing) IsEmpty() bool { return len(r.configs) == 0 }

func (r *RootKeyRing) Active() *RootKeyConfig {
	for _, config := range r.configs {
		if config.IsActive() {
			return config
		}
	}
	return nil
}

func (r *RootKeyRing) Staged() *RootKeyConfig {
	for _, config := range r.configs {
		if config.IsStaged() {
			return config
		}
	}
	return nil
}

func (r *RootKeyRing) Retained() *RootKeyConfig {
	if retained := r.RetainedNewestFirst(); len(retained) > 0 {
		return retained[0]
	}
	return nil
}

func (r *RootKeyRing) RetainedNewestFirst() []*RootKeyConfig {
	var retained []*RootKeyConfig
	for _, config := range r.configs {
		if config.IsRetained() {
			retained = append(retained, config)
		}
	}
	sort.SliceStable(retained, func(i, j int) bool { return retained[i].SupersededAt.After(*retained[j].SupersededAt) })
	return retained
}

func (r *RootKeyRing) RequireActive() (*RootKeyConfig, error) {
	active := r.Active()
	if active == nil {
		return nil, entityNotFound("KMS root config not found")
	}
	return active, nil
}

// ResolutionOrder is the order a boot tries the wrappings in: active, then
// staged (the key being rolled out), then retained.
func (r *RootKeyRing) ResolutionOrder() []*RootKeyConfig {
	var active, staged, activated []*RootKeyConfig
	for _, config := range r.configs {
		switch {
		case config.IsActive():
			active = append(active, config)
		case config.ActivatedAt == nil:
			staged = append(staged, config)
		default:
			activated = append(activated, config)
		}
	}
	return append(append(active, staged...), activated...)
}

type RootKeyPromotion struct {
	Active     *RootKeyConfig
	Retained   *RootKeyConfig
	Superseded []*RootKeyConfig
}

// Promote returns nil when the staged row is gone: another instance already promoted it.
func (r *RootKeyRing) Promote(stagedID uuid.UUID, fallbackKekLabel *string, now time.Time) (*RootKeyPromotion, error) {
	var staged *RootKeyConfig
	for _, config := range r.configs {
		if config.ID == stagedID {
			staged = config
		}
	}
	if staged == nil || !staged.IsStaged() {
		return nil, nil
	}
	active := r.Active()
	if active == nil {
		return nil, externalSystem("KMS root config is missing its active row")
	}
	superseded := r.RetainedNewestFirst()
	retained, err := active.Promote(staged, fallbackKekLabel, now)
	if err != nil {
		return nil, err
	}
	return &RootKeyPromotion{Active: active, Retained: retained, Superseded: superseded}, nil
}

func (r *RootKeyRing) AssertNoRotationInProgress() error {
	if r.Staged() != nil || r.Retained() != nil {
		return ruleViolation(rotationInProgress)
	}
	return nil
}

func (r *RootKeyRing) AssertCanStage(replaceStaged bool) error {
	active, err := r.RequireActive()
	if err != nil {
		return err
	}
	if err := active.AssertRotatable(); err != nil {
		return err
	}
	if r.Staged() != nil && !replaceStaged {
		return ruleViolation(alreadyStaged)
	}
	return nil
}

func (r *RootKeyRing) AssertStagedNotApplied(readEarlier *RootKeyRing) error {
	if readEarlier.Staged() != nil && r.Staged() == nil {
		return stateConflict("The staged key was applied by a running instance while this request was in flight, so it cannot be replaced. There is no rollback once a rotation takes effect.")
	}
	return nil
}

type RootKeyStatusActive struct {
	Label       *string
	Name        *string
	ActivatedAt time.Time
}

type RootKeyStatusStaged struct {
	Label     *string
	Name      *string
	CreatedAt time.Time
}

type RootKeyStatusExpiring struct {
	Label          *string
	Name           *string
	SupersededAt   time.Time
	LastResolvedAt *time.Time
	ExpiresAt      time.Time
}

type RootKeyStatus struct {
	EncryptionStrategy *RootKeyEncryptionStrategy
	Active             RootKeyStatusActive
	Staged             *RootKeyStatusStaged
	Expiring           *RootKeyStatusExpiring
}

func (r *RootKeyRing) Status(retentionDays int, currentKekLabel *string) (*RootKeyStatus, error) {
	active, err := r.RequireActive()
	if err != nil {
		return nil, err
	}
	status := &RootKeyStatus{EncryptionStrategy: active.Strategy, Active: RootKeyStatusActive{Label: active.KekLabel, Name: active.KekName, ActivatedAt: active.CreatedAt}}
	if status.Active.Label == nil {
		status.Active.Label = currentKekLabel
	}
	if active.ActivatedAt != nil {
		status.Active.ActivatedAt = *active.ActivatedAt
	}
	if staged := r.Staged(); staged != nil {
		status.Staged = &RootKeyStatusStaged{Label: staged.KekLabel, Name: staged.KekName, CreatedAt: staged.CreatedAt}
	}
	if retained := r.Retained(); retained != nil {
		status.Expiring = &RootKeyStatusExpiring{
			Label: retained.KekLabel, Name: retained.KekName, SupersededAt: *retained.SupersededAt,
			LastResolvedAt: retained.LastResolvedAt, ExpiresAt: *retained.RemovalEligibleAt(retentionDays),
		}
	}
	return status, nil
}

// KekHistoryEntry is one kms_kek_history row: a label of an instance
// encryption key that was once active, kept after the wrapping itself is removed.
type KekHistoryEntry struct {
	ID           uuid.UUID
	KekLabel     string
	KekName      *string
	ActivatedAt  time.Time
	SupersededAt *time.Time
	RetiredAt    *time.Time
	CreatedAt    time.Time
	UpdatedAt    time.Time
}

func NewKekHistoryEntry(kekLabel string, kekName *string, activatedAt time.Time) (*KekHistoryEntry, error) {
	name, err := NormalizeKekName(kekName)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	return &KekHistoryEntry{ID: uuid.New(), KekLabel: kekLabel, KekName: name, ActivatedAt: activatedAt, CreatedAt: now, UpdatedAt: now}, nil
}

func (e *KekHistoryEntry) Supersede(at time.Time) { e.SupersededAt = &at }
func (e *KekHistoryEntry) Retire(at time.Time)    { e.RetiredAt = &at }
