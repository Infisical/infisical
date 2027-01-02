// Package objectstorage decides where an org's files live in a bucket.
//
// Every object key is <prefix>/orgs/<orgId>/<product>/<namespace folders>/<file>. A product
// declares its namespaces ("sessions/{sessionId}/logs/{file}") once at startup; the checks here
// make sure no id supplied at runtime can land a file in another namespace's folder, or in
// another org's.
package objectstorage

import (
	"fmt"
	"regexp"
	"slices"
	"strings"
)

const (
	maxPieceLength = 128
	maxKeyBytes    = 1024
	fileSegment    = "{file}"
)

var (
	idPattern       = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
	fileNamePattern = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
	idSlotPattern   = regexp.MustCompile(`^\{([A-Za-z][A-Za-z0-9]*)\}$`)
)

// utf16Length is how JavaScript measures a string; the piece limit was defined that way.
func utf16Length(value string) int {
	length := 0
	for _, r := range value {
		length++
		if r > 0xFFFF {
			length++
		}
	}
	return length
}

func safePiece(value string, pattern *regexp.Regexp) bool {
	return value != "" && utf16Length(value) <= maxPieceLength && value != "." && value != ".." && pattern.MatchString(value)
}

// CheckID refuses an id that could change the folder an object lands in.
func CheckID(id string) error {
	if !safePiece(id, idPattern) {
		return fmt.Errorf("Invalid object id '%s'", id) //nolint:staticcheck // TS message
	}
	return nil
}

// CheckFileName refuses a file name that could change the folder an object lands in.
func CheckFileName(name string) error {
	if !safePiece(name, fileNamePattern) {
		return fmt.Errorf("Invalid object name '%s'", name) //nolint:staticcheck // TS message
	}
	return nil
}

// IsDirectoryBucket reports an S3 Express directory bucket, which lacks some S3 features.
func IsDirectoryBucket(bucket string) bool { return strings.HasSuffix(bucket, "--x-s3") }

// OrgsFolder is the folder holding every org's files. prefix may be empty.
func OrgsFolder(prefix string) string {
	if prefix == "" {
		return "orgs/"
	}
	return prefix + "/orgs/"
}

// ProductFolder is one product's folder inside one org's.
func ProductFolder(prefix, orgID, product string) (string, error) {
	if err := CheckID(orgID); err != nil {
		return "", err
	}
	return OrgsFolder(prefix) + orgID + "/" + product + "/", nil
}

type segment struct {
	// word is a fixed folder name; it is empty for an id slot.
	word string
	// slot is the name of the id that fills this folder.
	slot string
	raw  string
}

// Namespace is one kind of file a product stores.
type Namespace struct {
	ID      string
	Product string
	Path    string
	// folders are the path's segments without the trailing {file}.
	folders []segment
}

func parsePath(id, path string) ([]segment, error) {
	parts := strings.Split(path, "/")
	segments := make([]segment, len(parts))
	for i, part := range parts {
		if slot := idSlotPattern.FindStringSubmatch(part); slot != nil {
			segments[i] = segment{slot: slot[1], raw: part}
			continue
		}
		if !idPattern.MatchString(part) {
			return nil, fmt.Errorf("Storage namespace %q: %q must be a fixed word (letters, digits, - and _) or an {id}", id, part) //nolint:staticcheck // TS message
		}
		segments[i] = segment{word: part, raw: part}
	}
	return segments, nil
}

// DefineNamespace parses a namespace path such as "sessions/{sessionId}/logs/{file}".
func DefineNamespace(id, product, path string) (Namespace, error) {
	if !strings.HasSuffix(path, "/"+fileSegment) {
		return Namespace{}, fmt.Errorf("Storage namespace %q: its path must end in /%s", id, fileSegment) //nolint:staticcheck // TS message
	}
	segments, err := parsePath(id, path)
	if err != nil {
		return Namespace{}, err
	}
	return Namespace{ID: id, Product: product, Path: path, folders: segments[:len(segments)-1]}, nil
}

// words returns the namespace's fixed words and the index of the last one among its folders.
func (n Namespace) words() (words []string, last int) {
	last = -1
	for i, folder := range n.folders {
		if folder.word != "" {
			words = append(words, folder.word)
			last = i
		}
	}
	return words, last
}

// checkTakesTurns requires word, id, word, id, ... up to the last word, then only ids. Two words
// in a row would let an id of a sibling namespace equal the second word.
func (n Namespace) checkTakesTurns() error {
	_, last := n.words()
	if last == -1 {
		return fmt.Errorf("Storage namespace %q needs at least one fixed word in its path", n.ID) //nolint:staticcheck // TS message
	}
	for i, folder := range n.folders {
		wantsWord := i <= last && i%2 == 0
		if wantsWord != (folder.word != "") {
			expected := "id"
			if wantsWord {
				expected = "word"
			}
			return fmt.Errorf("Storage namespace %q: %q is in a place where an %s should be", n.ID, folder.raw, expected) //nolint:staticcheck // TS message
		}
	}
	return nil
}

// CheckNamespaces runs the startup checks over every registered namespace: unique ids, words and
// ids taking turns, and a last word no other namespace of the same product uses.
func CheckNamespaces(namespaces []Namespace) error {
	seen := map[string]bool{}
	for _, namespace := range namespaces {
		if seen[namespace.ID] {
			return fmt.Errorf("Storage namespace %q is registered twice", namespace.ID) //nolint:staticcheck // TS message
		}
		seen[namespace.ID] = true
		if err := namespace.checkTakesTurns(); err != nil {
			return err
		}
	}
	for i, namespace := range namespaces {
		words, _ := namespace.words()
		lastWord := words[len(words)-1]
		for j, other := range namespaces {
			if i == j || other.Product != namespace.Product {
				continue
			}
			if otherWords, _ := other.words(); slices.Contains(otherWords, lastWord) {
				return fmt.Errorf("Storage namespace %q ends in %q, which %q also uses", namespace.ID, lastWord, other.ID) //nolint:staticcheck // TS message
			}
		}
	}
	return nil
}

// Folder fills the namespace's id slots and returns its folder under productFolder.
func (n Namespace) Folder(productFolder string, ids map[string]string) (string, error) {
	pieces := make([]string, len(n.folders))
	for i, folder := range n.folders {
		if folder.word != "" {
			pieces[i] = folder.word
			continue
		}
		value, ok := ids[folder.slot]
		if !ok {
			return "", fmt.Errorf("Missing '%s' for the object path", folder.slot) //nolint:staticcheck // TS message
		}
		if err := CheckID(value); err != nil {
			return "", err
		}
		pieces[i] = value
	}
	return productFolder + strings.Join(pieces, "/") + "/", nil
}

// ObjectKey is the full key of a file in folder, which S3 limits to 1,024 bytes.
func ObjectKey(folder, name string) (string, error) {
	if err := CheckFileName(name); err != nil {
		return "", err
	}
	key := folder + name
	if len(key) > maxKeyBytes {
		return "", fmt.Errorf("The object path is longer than %d bytes", maxKeyBytes) //nolint:staticcheck // TS message
	}
	return key, nil
}

const bucketNameRule = "Must be 3 to 63 characters: lowercase letters, numbers, dots and hyphens, starting and ending with a letter or number"

var (
	bucketNamePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$`)
	keyPrefixPattern  = regexp.MustCompile(`^[A-Za-z0-9!\-_.'()/]*$`)
)

// InvalidInput is a bucket name or key prefix that breaks a rule. Message is the text shown next to
// the field.
type InvalidInput struct {
	Message string
}

func (e *InvalidInput) Error() string { return e.Message }

// ValidateBucketName checks an S3 bucket name typed by a user or set in OBJECT_STORAGE_S3_BUCKET.
// It returns the trimmed name, or an *InvalidInput.
func ValidateBucketName(name string) (string, error) {
	name = strings.TrimSpace(name)
	if !bucketNamePattern.MatchString(name) {
		return "", &InvalidInput{Message: bucketNameRule}
	}
	return name, nil
}

// ValidateKeyPrefix checks the folder an external bucket's files go under, and the instance's
// OBJECT_STORAGE_S3_PREFIX. It returns the trimmed prefix (which may be empty), or an
// *InvalidInput.
func ValidateKeyPrefix(prefix string, maxLength int) (string, error) {
	prefix = strings.TrimSpace(prefix)
	if utf16Length(prefix) > maxLength {
		return "", &InvalidInput{Message: fmt.Sprintf("May be at most %d characters", maxLength)}
	}
	if !keyPrefixPattern.MatchString(prefix) {
		return "", &InvalidInput{Message: "May only contain letters, numbers and ! - _ . ' ( ) /"}
	}
	if prefix == "" {
		return "", nil
	}
	folders := strings.Split(prefix, "/")
	if slices.Contains(folders, "") {
		return "", &InvalidInput{Message: "Must be folder names separated by single slashes, with no slash at the start or end, like 'logs/agent-vault'"}
	}
	if slices.Contains(folders, ".") || slices.Contains(folders, "..") {
		return "", &InvalidInput{Message: "May not use '.' or '..' as a folder name"}
	}
	return prefix, nil
}
