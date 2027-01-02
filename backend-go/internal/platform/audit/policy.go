package auditlog

import "time"

// MaxExpiresAt caps every expiry: ClickHouse's DateTime64(3) cannot hold dates much past it.
var MaxExpiresAt = time.Date(2100, 1, 1, 0, 0, 0, 0, time.UTC)

// MaxProjectRetentionDays bounds the retention a project can ask for.
const MaxProjectRetentionDays = 36_500

// EventClassSwitches are the two classes an organization can turn off.
type EventClassSwitches struct {
	Authentication bool
	Authorization  bool
}

// Policy decides whether an event is kept and until when.
type Policy struct {
	// RetentionDays is the plan's retention: nil keeps logs forever, 0 keeps none.
	RetentionDays *int
	// ProjectRetentionDays is honored only when it is within the plan's retention.
	ProjectRetentionDays *int
	// EventClasses is nil when the switches were not loaded; every class is then kept.
	EventClasses *EventClassSwitches
}

// IsWithinPlan reports whether a project may keep logs for days under the plan's retention.
func IsWithinPlan(days int, planRetentionDays *int) bool {
	return planRetentionDays == nil || days <= *planRetentionDays
}

// NeedsEventClasses reports whether keeping this event depends on the switches.
func NeedsEventClasses(eventType EventType) bool { return !ClassOf(eventType).IsAlwaysRecorded() }

// KeepsLogs reports whether the plan keeps audit logs at all.
func (p Policy) KeepsLogs() bool { return p.RetentionDays == nil || *p.RetentionDays > 0 }

// Keeps reports whether an event of this type is recorded.
func (p Policy) Keeps(eventType EventType) bool {
	if !p.KeepsLogs() {
		return false
	}
	class := ClassOf(eventType)
	if class.IsAlwaysRecorded() || p.EventClasses == nil {
		return true
	}
	if class == EventClassAuthorization {
		return p.EventClasses.Authorization
	}
	return p.EventClasses.Authentication
}

// ExpiresAt is when a log created at createdAt is pruned.
func (p Policy) ExpiresAt(createdAt time.Time) time.Time {
	days := p.RetentionDays
	if p.ProjectRetentionDays != nil && *p.ProjectRetentionDays != 0 && IsWithinPlan(*p.ProjectRetentionDays, p.RetentionDays) {
		days = p.ProjectRetentionDays
	}
	if days == nil {
		return MaxExpiresAt
	}
	expiresAt := createdAt.Add(time.Duration(*days) * 24 * time.Hour)
	if expiresAt.After(MaxExpiresAt) {
		return MaxExpiresAt
	}
	return expiresAt
}
