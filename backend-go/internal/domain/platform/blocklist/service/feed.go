package service

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/blocklist/models"
)

var expiryShape = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]([01]\d|2[0-3]):?[0-5]\d)$`)

// ParseFeed reads the License Server's blocklist reply. Entries are read one at a time, so a new
// entry type or one malformed row is skipped rather than dropping the whole list. A reply without
// `entries` is an error: the caller keeps the last list instead of lifting every block.
func ParseFeed(raw json.RawMessage) (entries []models.Entry, skipped int, err error) {
	var reply struct {
		Entries *[]json.RawMessage `json:"entries"`
	}
	if err := json.Unmarshal(raw, &reply); err != nil {
		return nil, 0, fmt.Errorf("blocklist: reading License Server reply: %w", err)
	}
	if reply.Entries == nil {
		return nil, 0, fmt.Errorf("blocklist: License Server reply has no entries")
	}
	entries = make([]models.Entry, 0, len(*reply.Entries))
	for _, rawEntry := range *reply.Entries {
		entry, ok := parseEntry(rawEntry)
		if !ok {
			skipped++
			continue
		}
		entries = append(entries, entry)
	}
	return entries, skipped, nil
}

func parseEntry(raw json.RawMessage) (models.Entry, bool) {
	var wire struct {
		ID        *string `json:"id"`
		Type      string  `json:"type"`
		Value     *string `json:"value"`
		Message   *string `json:"message"`
		ExpiresAt *string `json:"expires_at"`
	}
	if err := json.Unmarshal(raw, &wire); err != nil || wire.ID == nil || wire.Value == nil {
		return models.Entry{}, false
	}
	entry := models.Entry{ID: *wire.ID, Type: models.EntryType(wire.Type), Value: strings.ToLower(strings.TrimSpace(*wire.Value))}
	if !entry.Type.Valid() || entry.Value == "" {
		return models.Entry{}, false
	}
	if wire.Message != nil {
		entry.Message = *wire.Message
	}
	if wire.ExpiresAt != nil {
		expiresAt, err := parseExpiry(*wire.ExpiresAt)
		if err != nil {
			return models.Entry{}, false
		}
		entry.ExpiresAt = &expiresAt
	}
	return entry, true
}

func parseExpiry(value string) (time.Time, error) {
	parts := expiryShape.FindStringSubmatch(value)
	if parts == nil {
		return time.Time{}, fmt.Errorf("invalid blocklist expiry")
	}
	layout := "2006-01-02T15:04"
	if parts[2] != "" {
		layout += ":05"
	}
	zone := "Z07:00"
	if len(parts[4]) == 5 {
		zone = "Z0700"
	}
	return time.Parse(layout+zone, value)
}
