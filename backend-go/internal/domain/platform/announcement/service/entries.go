package service

import (
	"encoding/json"
	"errors"
	"net/url"
	"strings"

	"github.com/infisical/api/internal/domain/platform/announcement/models"
)

type entry struct {
	ID        string  `json:"id"`
	Title     string  `json:"title"`
	Body      string  `json:"body"`
	ImageURL  *string `json:"imageUrl"`
	Link      *string `json:"link"`
	LinkLabel *string `json:"linkLabel"`
	Published string  `json:"published"`
}

func parseEntries(raw []byte) ([]entry, error) {
	var rows []entry
	if err := json.Unmarshal(raw, &rows); err != nil {
		return nil, err
	}
	if rows == nil {
		return nil, errors.New("expected an announcement array")
	}
	return rows, nil
}

func toModels(rows []entry) []models.Announcement {
	out := make([]models.Announcement, len(rows))
	for i := range rows {
		r := &rows[i]
		out[i] = models.Announcement{ID: r.ID, Title: r.Title, Body: r.Body, ImageURL: r.ImageURL, Link: r.Link, LinkLabel: r.LinkLabel, Published: r.Published}
	}
	return out
}

func fromModels(rows []models.Announcement) []entry {
	out := make([]entry, len(rows))
	for i := range rows {
		r := &rows[i]
		out[i] = entry{ID: r.ID, Title: r.Title, Body: r.Body, ImageURL: r.ImageURL, Link: r.Link, LinkLabel: r.LinkLabel, Published: r.Published}
	}
	return out
}

func sanitizeLink(link *string) *string {
	if link == nil {
		return nil
	}
	raw := strings.TrimFunc(*link, func(r rune) bool { return r <= ' ' })
	raw = strings.NewReplacer("\t", "", "\n", "", "\r", "").Replace(raw)
	scheme, rest, _ := strings.Cut(raw, ":")
	if !strings.EqualFold(scheme, "http") && !strings.EqualFold(scheme, "https") {
		return nil
	}
	// WHATWG special URLs accept a host even without a literal "//".
	raw = scheme + "://" + strings.TrimLeft(strings.ReplaceAll(rest, "\\", "/"), "/")
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Hostname() == "" {
		return nil
	}
	return link
}
