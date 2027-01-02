package service

import (
	"strconv"

	"github.com/google/uuid"
)

func deref(p **uuid.UUID) *uuid.UUID {
	if p == nil {
		return nil
	}
	return *p
}

// derefString renders an absent name as "undefined", as the TS template literal does.
func derefString(p *string) string {
	if p == nil {
		return "undefined"
	}
	return *p
}

func equalInt(a, b *int) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

func itoa(n int) string { return strconv.Itoa(n) }
