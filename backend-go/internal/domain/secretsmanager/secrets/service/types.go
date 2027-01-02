package service

// Type is a secret's visibility: shared with the project, or a user's personal override of a shared secret.
type Type string

const (
	TypeShared   Type = "shared"
	TypePersonal Type = "personal"
)

// TagSlugs are the slugs permission conditions on secretTags match against.
func (s *Secret) TagSlugs() []string {
	slugs := make([]string, len(s.Tags))
	for i, tag := range s.Tags {
		slugs[i] = tag.Slug
	}
	return slugs
}
