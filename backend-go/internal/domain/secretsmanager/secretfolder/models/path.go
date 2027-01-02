package models

import (
	"fmt"
	"path"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

// ValidName reports whether name is a legal folder name: letters, digits, dashes and underscores.
func ValidName(name string) bool {
	if name == "" {
		return false
	}
	for _, r := range name {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '-', r == '_':
		default:
			return false
		}
	}
	return true
}

// ValidSecretPath reports whether every segment of p is a legal folder name.
func ValidSecretPath(p string) bool {
	for _, segment := range strings.Split(p, "/") {
		if segment != "" && !ValidName(segment) {
			return false
		}
	}
	return true
}

// CanonicalPath returns p with a leading slash, no empty segments and no trailing slash.
func CanonicalPath(p string) string {
	return "/" + strings.Join(Segments(p), "/")
}

// Segments splits p into its folder names.
func Segments(p string) []string {
	var out []string
	for _, segment := range strings.Split(p, "/") {
		if segment != "" {
			out = append(out, segment)
		}
	}
	return out
}

// JoinPath joins a folder path and a child name the way path.posix.join does.
func JoinPath(parent, name string) string { return path.Join("/", parent, name) }

// ParseSecretPath validates p the way the folder DAL does before resolving it and returns its segments.
func ParseSecretPath(p string) ([]string, error) {
	if !ValidSecretPath(p) {
		return nil, errutil.BadRequest("Invalid secret path. Only alphanumeric characters, dashes, and underscores are allowed.")
	}
	return Segments(p), nil
}

// CheckDepth refuses a folder that would sit more than MaxDepth levels below the root.
func CheckDepth(parentPath, name string) error {
	if len(Segments(parentPath))+1 > MaxDepth {
		return errutil.BadRequest(fmt.Sprintf("Folder '%s' in path '%s' would be nested deeper than the maximum of %d levels.", name, parentPath, MaxDepth))
	}
	return nil
}
