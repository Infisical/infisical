package models

import (
	"time"

	"github.com/google/uuid"
)

type User struct {
	ID        uuid.UUID
	Username  string
	Email     string
	FirstName string
	Accepted  bool
}
type Code struct {
	ID        uuid.UUID
	Hash      string
	ExpiresAt time.Time
}
type Link struct{ Email, URL string }
type Project struct{ ID, Name string }
type Result struct {
	Links          *[]Link
	Projects       []Project
	FailedProjects []string
	PAMFailed      bool
}
