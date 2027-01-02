// Package models holds PKI collections: named groups of CAs and certificates within a Certificate Manager project.
package models

import (
	"errors"
	"time"

	"github.com/google/uuid"
)

type Collection struct {
	id          uuid.UUID
	projectID   string
	name        string
	description string
	createdAt   time.Time
	updatedAt   time.Time
}

type CollectionRecord struct {
	ID          uuid.UUID
	ProjectID   string
	Name        string
	Description string
	CreatedAt   time.Time
	UpdatedAt   time.Time
}

func NewCollection(projectID, name, description string) (*Collection, error) {
	if projectID == "" {
		return nil, errors.New("pki collection needs a project")
	}
	return &Collection{projectID: projectID, name: name, description: description}, nil
}

func RestoreCollection(r CollectionRecord) *Collection {
	return &Collection{id: r.ID, projectID: r.ProjectID, name: r.Name, description: r.Description, createdAt: r.CreatedAt, updatedAt: r.UpdatedAt}
}

func (c *Collection) ID() uuid.UUID        { return c.id }
func (c *Collection) ProjectID() string    { return c.projectID }
func (c *Collection) Name() string         { return c.name }
func (c *Collection) Description() string  { return c.description }
func (c *Collection) CreatedAt() time.Time { return c.createdAt }
func (c *Collection) UpdatedAt() time.Time { return c.updatedAt }

// Edit changes the fields that were given and leaves the others.
func (c *Collection) Edit(name, description *string) {
	if name != nil {
		c.name = *name
	}
	if description != nil {
		c.description = *description
	}
}

func (c *Collection) Record() CollectionRecord {
	return CollectionRecord{ID: c.id, ProjectID: c.projectID, Name: c.name, Description: c.description, CreatedAt: c.createdAt, UpdatedAt: c.updatedAt}
}
