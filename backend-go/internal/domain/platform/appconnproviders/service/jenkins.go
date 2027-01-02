package service

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"sort"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	jenkinsMaxFolderDepth = 10
	jenkinsPageSize       = 100
	jenkinsMaxPages       = 100
)

type jenkinsCredentials struct {
	InstanceURL string `json:"instanceUrl"`
	Username    string `json:"username"`
	APIToken    string `json:"apiToken"`
}

type JenkinsFolder struct {
	FullName string
}

// jenkinsItem is a job or a folder. Folders, organization folders and multibranch projects expose
// their children as jobs; a plain job has no jobs field at all, hence the raw value.
type jenkinsItem struct {
	FullName string          `json:"fullName"`
	Jobs     json.RawMessage `json:"jobs"`
}

func (i jenkinsItem) children() ([]jenkinsItem, bool) {
	var children []jenkinsItem
	if len(i.Jobs) == 0 || json.Unmarshal(i.Jobs, &children) != nil || children == nil {
		return nil, false
	}
	return children, true
}

// jenkinsFolderTree spells out each level, because the tree parameter cannot recurse. The innermost
// level asks only for names, which shows whether a folder at the depth limit has anything below it.
func jenkinsFolderTree(depth int) string {
	if depth == 0 {
		return "jobs[name]"
	}
	return "jobs[name,fullName," + jenkinsFolderTree(depth-1) + "]"
}

// ListJenkinsFolders lists every folder down to the depth limit, by full name.
func (l *Lookups) ListJenkinsFolders(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) ([]JenkinsFolder, error) {
	var credentials jenkinsCredentials
	if _, err := l.connectDirect(ctx, actor, models.AppJenkins, connectionID, &credentials); err != nil {
		return nil, err
	}
	roots, err := l.jenkinsRootItems(ctx, credentials)
	if err != nil {
		if isRequestRefusal(err) {
			return nil, err
		}
		l.logger.ErrorContext(ctx, "Failed to list Jenkins folders", "error", err, "appConnectionId", connectionID)
		return nil, errutil.BadRequest("Failed to list Jenkins folders: %s", jenkinsErrorMessage(err))
	}

	folders := []JenkinsFolder{}
	truncated := false
	var collect func(items []jenkinsItem, depth int)
	collect = func(items []jenkinsItem, depth int) {
		for _, item := range items {
			children, isFolder := item.children()
			if !isFolder || item.FullName == "" {
				continue
			}
			folders = append(folders, JenkinsFolder{FullName: item.FullName})
			if depth == jenkinsMaxFolderDepth {
				truncated = truncated || len(children) > 0
				continue
			}
			collect(children, depth+1)
		}
	}
	collect(roots, 1)
	if truncated {
		l.logger.WarnContext(ctx, "Jenkins folders nested deeper than the depth limit were not listed", "appConnectionId", connectionID)
	}
	sort.SliceStable(folders, func(i, j int) bool { return folders[i].FullName < folders[j].FullName })
	return folders, nil
}

// jenkinsRootItems pages through the root listing. Jenkins reports no total, so a short page is
// the only sign the list ended; a list past the page cap is refused rather than returned partial.
func (l *Lookups) jenkinsRootItems(ctx context.Context, credentials jenkinsCredentials) ([]jenkinsItem, error) {
	headers := basic(credentials.Username, credentials.APIToken)
	headers["Accept-Language"] = "en"
	tree := jenkinsFolderTree(jenkinsMaxFolderDepth)

	var items []jenkinsItem
	for page := 0; page < jenkinsMaxPages; page++ {
		offset := page * jenkinsPageSize
		var body struct {
			Jobs []jenkinsItem `json:"jobs"`
		}
		target := withQuery(trimTrailingSlash(credentials.InstanceURL)+"/api/json", url.Values{
			"tree": {fmt.Sprintf("%s{%d,%d}", tree, offset, offset+jenkinsPageSize)},
		})
		if err := l.doJSON(ctx, httpCall{URL: target, Headers: headers}, &body); err != nil {
			return nil, err
		}
		items = append(items, body.Jobs...)
		if len(body.Jobs) < jenkinsPageSize {
			return items, nil
		}
	}
	return nil, errutil.BadRequest(
		"Jenkins returned more than %d items, which exceeds the %d page listing cap. Refusing to continue with an incomplete list.",
		jenkinsMaxPages*jenkinsPageSize, jenkinsMaxPages)
}

func jenkinsErrorMessage(err error) string {
	switch status := responseStatus(err); {
	case status == http.StatusUnauthorized:
		return "Jenkins rejected the username or API token"
	case status == http.StatusForbidden:
		return "the Jenkins user is missing a permission this action requires"
	case status == http.StatusNotFound:
		return "Jenkins could not find the requested resource. Check the instance URL, including any context path such as /jenkins, and that the user has Job/Read and Credentials/View on the target"
	case status >= 300 && status < 400:
		return "Jenkins redirected the request. Use the exact instance URL, with https and any context path such as /jenkins"
	}
	return requestMessage(err)
}
