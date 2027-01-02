package models

import "time"

type Announcement struct {
	ID, Title, Body, Published string
	ImageURL, Link, LinkLabel  *string
}

type UserState struct {
	CreatedAt time.Time
	LastSeen  *string
}
