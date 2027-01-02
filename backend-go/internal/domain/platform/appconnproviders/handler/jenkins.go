package handler

import (
	"context"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type jenkinsFolder struct {
	FullName string `json:"fullName"`
}

type jenkinsFoldersRes struct {
	Folders []jenkinsFolder `json:"folders"`
}

func (h *Handler) registerJenkins(r *route.Router) {
	lookup(r, "/{connectionId}/folders", "listJenkinsFolders", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*jenkinsFoldersRes, error) {
			folders, err := h.lookups.ListJenkinsFolders(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			res := jenkinsFoldersRes{Folders: make([]jenkinsFolder, 0, len(folders))}
			for _, folder := range folders {
				res.Folders = append(res.Folders, jenkinsFolder{FullName: folder.FullName})
			}
			return &res, nil
		})
}
