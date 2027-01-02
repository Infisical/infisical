package service

import "time"

// The result types are both the response bodies and the cached values, so their json tags are the
// cache format shared with the TypeScript pods.

type Calendar struct {
	Rotations []CalendarRotation `json:"rotations"`
	Reminders []CalendarReminder `json:"reminders"`
}

type CalendarRotation struct {
	ID                    string     `json:"id"`
	Name                  string     `json:"name"`
	Type                  string     `json:"type"`
	NextRotationAt        *time.Time `json:"nextRotationAt"`
	Environment           string     `json:"environment"`
	SecretPath            string     `json:"secretPath"`
	SecretKeys            []string   `json:"secretKeys"`
	RotationInterval      int        `json:"rotationInterval"`
	RotationStatus        *string    `json:"rotationStatus"`
	IsAutoRotationEnabled bool       `json:"isAutoRotationEnabled"`
}

type CalendarReminder struct {
	ID               string    `json:"id"`
	SecretID         *string   `json:"secretId"`
	SecretKey        string    `json:"secretKey"`
	NextReminderDate time.Time `json:"nextReminderDate"`
	Message          *string   `json:"message"`
	Environment      string    `json:"environment"`
	SecretPath       string    `json:"secretPath"`
	RepeatDays       *int      `json:"repeatDays"`
}

type AccessVolume struct {
	Days []AccessVolumeDay `json:"days"`
}

type AccessVolumeDay struct {
	Date   string              `json:"date"`
	Total  int                 `json:"total"`
	Actors []AccessVolumeActor `json:"actors"`
}

type AccessVolumeActor struct {
	Name  string `json:"name"`
	Type  string `json:"type"`
	Count int    `json:"count"`
}

type AuthMethods struct {
	Methods []MethodCount `json:"methods"`
}

type MethodCount struct {
	Method string `json:"method"`
	Count  int    `json:"count"`
}

type Summary struct {
	UpcomingRotations []SummaryRotation `json:"upcomingRotations"`
	FailedRotations   []SummaryRotation `json:"failedRotations"`
	UpcomingReminders []SummaryReminder `json:"upcomingReminders"`
	OverdueReminders  []SummaryReminder `json:"overdueReminders"`
	StaleSecrets      []StaleSecret     `json:"staleSecrets"`
	TotalStaleCount   int               `json:"totalStaleCount"`
}

type SummaryRotation struct {
	Name           string     `json:"name"`
	Environment    string     `json:"environment"`
	SecretPath     string     `json:"secretPath"`
	NextRotationAt *time.Time `json:"nextRotationAt"`
	RotationStatus *string    `json:"rotationStatus"`
}

type SummaryReminder struct {
	SecretKey        string    `json:"secretKey"`
	Environment      string    `json:"environment"`
	SecretPath       string    `json:"secretPath"`
	NextReminderDate time.Time `json:"nextReminderDate"`
}

type StaleSecret struct {
	Key         string    `json:"key"`
	Environment string    `json:"environment"`
	SecretPath  string    `json:"secretPath"`
	UpdatedAt   time.Time `json:"updatedAt"`
}

type Environment struct {
	Name string `json:"name"`
	Slug string `json:"slug"`
}

type ProjectDuplication struct {
	SecretBlindIndexEnabled bool                    `json:"secretBlindIndexEnabled"`
	Groups                  []ProjectDuplicateGroup `json:"groups"`
}

type ProjectDuplicateGroup struct {
	Secrets []ProjectSecretLocation `json:"secrets"`
}

type ProjectSecretLocation struct {
	Key         string      `json:"key"`
	Environment Environment `json:"environment"`
	SecretPath  string      `json:"secretPath"`
}

type OrgDuplication struct {
	OrgWideSecretValueTrackingEnabled bool                `json:"orgWideSecretValueTrackingEnabled"`
	Groups                            []OrgDuplicateGroup `json:"groups"`
}

type OrgDuplicateGroup struct {
	ProjectCount  int                 `json:"projectCount"`
	LocationCount int                 `json:"locationCount"`
	Secrets       []OrgSecretLocation `json:"secrets"`
}

type OrgSecretLocation struct {
	Key         string      `json:"key"`
	ProjectID   string      `json:"projectId"`
	ProjectName string      `json:"projectName"`
	Environment Environment `json:"environment"`
	SecretPath  string      `json:"secretPath"`
}

type Counts struct {
	SecretCount         int  `json:"secretCount"`
	FolderCount         int  `json:"folderCount"`
	DynamicSecretCount  int  `json:"dynamicSecretCount"`
	SecretRotationCount int  `json:"secretRotationCount"`
	HoneyTokenCount     *int `json:"honeyTokenCount"`
}

type UsageInsights struct {
	ActiveLeases int `json:"activeLeases"`
	Users        int `json:"users"`
	Identities   int `json:"identities"`
}

type ProjectWarning struct {
	ProjectID     string          `json:"projectId"`
	ProjectName   string          `json:"projectName"`
	ProjectSlug   string          `json:"projectSlug"`
	TotalSecrets  int             `json:"totalSecrets"`
	SeverityScore int             `json:"severityScore"`
	Warnings      ProjectWarnings `json:"warnings"`
}

type ProjectWarnings struct {
	DuplicatedSecrets *int `json:"duplicatedSecrets"`
	StaleSecrets      int  `json:"staleSecrets"`
	FailedRotations   int  `json:"failedRotations"`
	FailedSyncs       int  `json:"failedSyncs"`
	OrphanedLeases    int  `json:"orphanedLeases"`
}

// projectWarningsChunk is one cached chunk of the org's projects, ranked by severity.
type projectWarningsChunk struct {
	Projects           []ProjectWarning `json:"projects"`
	TotalProjects      int              `json:"totalProjects"`
	ProjectsWithIssues int              `json:"projectsWithIssues"`
}

type ProjectWarningsPage struct {
	Projects           []ProjectWarning `json:"projects"`
	TotalProjects      int              `json:"totalProjects"`
	ProjectsWithIssues int              `json:"projectsWithIssues"`
	Offset             int              `json:"offset"`
	Limit              int              `json:"limit"`
}

type StaticSecretsUsage struct {
	Weeks []WeekUsage `json:"weeks"`
}

type WeekUsage struct {
	WeekStart    string `json:"weekStart"`
	TotalSecrets int    `json:"totalSecrets"`
	IsPartial    bool   `json:"isPartial"`
}

type weekCount struct {
	WeekStart string `json:"weekStart"`
	Count     int    `json:"count"`
}
