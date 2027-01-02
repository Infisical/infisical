// Package models holds the dashboard's search rules: how a free-text search that contains a slash
// is split into a folder path and a secret name.
package models

import "strings"

// Search is a dashboard search split into the secret name to match and the folder path to match it
// in. An empty Path searches every folder.
type Search struct {
	Name string
	Path string
}

// ParseSearch splits "prod/api" into the name "api" and the lower-cased path "/prod". A search of
// "/" is the search root itself.
func ParseSearch(search string) Search {
	if search == "" {
		return Search{}
	}
	if !strings.Contains(search, "/") {
		return Search{Name: search}
	}
	if search == "/" {
		return Search{Path: "/"}
	}
	segments := strings.Split(search, "/")
	name := segments[len(segments)-1]
	path := strings.ToLower(strings.Join(segments[:len(segments)-1], "/"))
	if path != "/" {
		path = strings.TrimSuffix(path, "/")
	}
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	return Search{Name: name, Path: path}
}

// PathMatches reports whether a folder path ends with the searched path, ignoring case.
func PathMatches(path, searchPath string) bool {
	return strings.HasSuffix(strings.ToLower(path), searchPath)
}

// InScope reports whether a folder is searched: a "/" search path means the search root only.
func InScope(path, searchPath, rootPath string) bool {
	if searchPath == "/" {
		return strings.EqualFold(path, rootPath)
	}
	return PathMatches(path, searchPath)
}

// ResolveDeepSearch splits the search only when the derived path names an existing folder;
// otherwise the whole search, slashes included, is matched literally (a URL stored as a value).
func ResolveDeepSearch(search string, folderPaths []string) Search {
	parsed := ParseSearch(search)
	if parsed.Path == "" || parsed.Path == "/" {
		return parsed
	}
	for _, folderPath := range folderPaths {
		if PathMatches(folderPath, parsed.Path) {
			return parsed
		}
	}
	return Search{Name: search}
}
