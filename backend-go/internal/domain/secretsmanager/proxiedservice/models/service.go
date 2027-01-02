package models

import "time"

// Service is a proxied service: the hosts the agent proxy brokers for a secret folder. Where the
// folder sits (project, environment) is read with it, because every permission check needs it.
type Service struct {
	id          string
	name        string
	hostPattern string
	isEnabled   bool
	folderID    string
	createdAt   time.Time
	updatedAt   time.Time
	lastUsedAt  *time.Time

	projectID       string
	environmentSlug string
}

// ServiceRecord is a stored proxied service joined with the environment of its folder.
type ServiceRecord struct {
	ID          string
	Name        string
	HostPattern string
	IsEnabled   bool
	FolderID    string
	CreatedAt   time.Time
	UpdatedAt   time.Time
	LastUsedAt  *time.Time

	ProjectID       string
	EnvironmentSlug string
}

// RestoreService rebuilds a service from storage without re-validating it.
func RestoreService(r ServiceRecord) *Service {
	return &Service{
		id: r.ID, name: r.Name, hostPattern: r.HostPattern, isEnabled: r.IsEnabled, folderID: r.FolderID,
		createdAt: r.CreatedAt, updatedAt: r.UpdatedAt, lastUsedAt: r.LastUsedAt,
		projectID: r.ProjectID, environmentSlug: r.EnvironmentSlug,
	}
}

func (s *Service) Record() ServiceRecord {
	return ServiceRecord{
		ID: s.id, Name: s.name, HostPattern: s.hostPattern, IsEnabled: s.isEnabled, FolderID: s.folderID,
		CreatedAt: s.createdAt, UpdatedAt: s.updatedAt, LastUsedAt: s.lastUsedAt,
		ProjectID: s.projectID, EnvironmentSlug: s.environmentSlug,
	}
}

func (s *Service) ID() string              { return s.id }
func (s *Service) Name() string            { return s.name }
func (s *Service) HostPattern() string     { return s.hostPattern }
func (s *Service) IsEnabled() bool         { return s.isEnabled }
func (s *Service) FolderID() string        { return s.folderID }
func (s *Service) CreatedAt() time.Time    { return s.createdAt }
func (s *Service) UpdatedAt() time.Time    { return s.updatedAt }
func (s *Service) LastUsedAt() *time.Time  { return s.lastUsedAt }
func (s *Service) ProjectID() string       { return s.projectID }
func (s *Service) EnvironmentSlug() string { return s.environmentSlug }

// IsRenamedBy reports whether name is a new name for the service; an empty name changes nothing.
func (s *Service) IsRenamedBy(name string) bool { return name != "" && name != s.name }

// Rename gives the service another name. Whether the folder already has one by that name is for
// the caller to check, since it needs the other services.
func (s *Service) Rename(name string) { s.name = name }

// RouteTo changes the hosts the service brokers.
func (s *Service) RouteTo(hostPattern string) { s.hostPattern = hostPattern }

func (s *Service) Enable()  { s.isEnabled = true }
func (s *Service) Disable() { s.isEnabled = false }
