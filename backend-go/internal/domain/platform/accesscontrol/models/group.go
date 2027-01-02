package models

import (
	"crypto/rand"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
)

type GroupRecord struct {
	ID        uuid.UUID
	OrgID     uuid.UUID
	Name      string
	Slug      string
	CreatedAt time.Time
	UpdatedAt time.Time
}

// Group is a set of users and identities that holds memberships as one actor. It belongs to the org
// that created it; a sub-org can link a root org's group, which gives the group a membership there
// without changing who owns it.
type Group struct {
	record GroupRecord
}

// GroupRef names a group, its own org and the root of its tree, which the org-access locks are keyed on.
type GroupRef struct {
	ID        uuid.UUID
	OrgID     uuid.UUID
	RootOrgID uuid.UUID
}

// NewGroup creates a group. Without a slug, one is derived from the name with a random suffix, so two
// groups can share a name's slug stem.
func NewGroup(orgID uuid.UUID, name, slug string, now time.Time) *Group {
	if slug == "" {
		slug = Slugify(name + "-" + randomAlphaNumeric(4))
	}
	return &Group{record: GroupRecord{ID: uuid.New(), OrgID: orgID, Name: name, Slug: slug, CreatedAt: now, UpdatedAt: now}}
}

func RestoreGroup(record GroupRecord) *Group { return &Group{record: record} }

func (g *Group) Record() GroupRecord  { return g.record }
func (g *Group) ID() uuid.UUID        { return g.record.ID }
func (g *Group) OrgID() uuid.UUID     { return g.record.OrgID }
func (g *Group) Name() string         { return g.record.Name }
func (g *Group) Slug() string         { return g.record.Slug }
func (g *Group) CreatedAt() time.Time { return g.record.CreatedAt }

// IsOwnedBy is false for a root org's group seen from a sub-org it is linked into.
func (g *Group) IsOwnedBy(orgID uuid.UUID) bool { return g.record.OrgID == orgID }

// Rename changes only what is given: a nil name and an empty slug stay. A new slug is slugified.
func (g *Group) Rename(name *string, slug string) {
	if name != nil {
		g.record.Name = *name
	}
	if slug != "" {
		g.record.Slug = Slugify(slug)
	}
}

func (g *Group) RefIn(rootOrgID uuid.UUID) GroupRef {
	return GroupRef{ID: g.record.ID, OrgID: g.record.OrgID, RootOrgID: rootOrgID}
}

var (
	lowerThenUpper  = regexp.MustCompile(`([a-z\d])([A-Z])`)
	acronymThenWord = regexp.MustCompile(`([A-Z]+)([A-Z][a-z\d]+)`)
	notSlugChars    = regexp.MustCompile(`[^a-z\d]+`)
)

// Slugify follows @sindresorhus/slugify for ASCII input: camelCase words are split, everything is
// lowercased, and each run of other characters becomes one dash. It does not transliterate, so
// non-ASCII letters are dropped where the npm package would romanize them.
func Slugify(text string) string {
	text = lowerThenUpper.ReplaceAllString(text, "$1 $2")
	text = acronymThenWord.ReplaceAllString(text, "$1 $2")
	text = strings.ReplaceAll(strings.ToLower(text), "&", " and ")
	return strings.Trim(notSlugChars.ReplaceAllString(text, "-"), "-")
}

const alphaNumerics = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"

func randomAlphaNumeric(length int) string {
	out := make([]byte, 0, length)
	buf := make([]byte, 1)
	for len(out) < length {
		_, _ = rand.Read(buf)
		// 248 is the largest multiple of 62 a byte holds; above it the draw would be biased.
		if buf[0] < 248 {
			out = append(out, alphaNumerics[int(buf[0])%len(alphaNumerics)])
		}
	}
	return string(out)
}
