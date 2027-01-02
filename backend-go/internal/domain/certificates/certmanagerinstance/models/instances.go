// Package models describes the Certificate Manager projects ("instances") of an organization and which one
// requests act on when they name none.
package models

import (
	"slices"
	"time"

	"golang.org/x/text/collate"
	"golang.org/x/text/language"
)

// Project is a Certificate Manager project of an organization.
type Project struct {
	ID        string
	Name      string
	Slug      string
	CreatedAt time.Time
}

// Org is the part of an organization that decides its active Certificate Manager project.
type Org struct {
	DefaultProjectID *string
}

// ResourceCounts are what a legacy instance holds: live certificates, syncs and alerts.
type ResourceCounts struct {
	Certificates int
	Syncs        int
	Alerts       int
}

// Instances are an organization's Certificate Manager projects, sorted by name, and its chosen default.
type Instances struct {
	projects         []Project
	defaultProjectID *string
}

// NewInstances sorts the projects by name the way the TS localeCompare does.
func NewInstances(projects []Project, org Org) *Instances {
	sorted := slices.Clone(projects)
	collator := collate.New(language.English)
	slices.SortStableFunc(sorted, func(a, b Project) int { return collator.CompareString(a.Name, b.Name) })
	return &Instances{projects: sorted, defaultProjectID: org.DefaultProjectID}
}

func (i *Instances) Projects() []Project { return i.projects }

func (i *Instances) DefaultProjectID() *string { return i.defaultProjectID }

func (i *Instances) IsMultiInstance() bool { return len(i.projects) > 1 }

// ActiveProjectID is the organization's default, else its only project, else nil.
func (i *Instances) ActiveProjectID() *string {
	if i.defaultProjectID != nil {
		return i.defaultProjectID
	}
	if len(i.projects) == 1 {
		id := i.projects[0].ID
		return &id
	}
	return nil
}

// Find returns the project with the ID, or false when it is not one of the organization's.
func (i *Instances) Find(projectID string) (Project, bool) {
	for _, p := range i.projects {
		if p.ID == projectID {
			return p, true
		}
	}
	return Project{}, false
}

// IsActive reports whether the project is the organization's chosen default.
func (i *Instances) IsActive(projectID string) bool {
	return i.defaultProjectID != nil && *i.defaultProjectID == projectID
}
