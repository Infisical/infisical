package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type keeperSharedFolder struct {
	UID  string `json:"uid" doc:"The UID of the Keeper shared folder."`
	Name string `json:"name" doc:"The name of the Keeper shared folder."`
}

type keeperSharedFoldersRes struct {
	SharedFolders []keeperSharedFolder `json:"sharedFolders"`
}

func (h *Handler) registerKeeper(r *route.Router) {
	route.Register(r, route.Route[connectionReq, keeperSharedFoldersRes]{
		Method:      http.MethodGet,
		Path:        "/{connectionId}/shared-folders",
		OperationID: "listKeeperSharedFolders",
		RateLimit:   route.ReadLimit,
		Auth:        sessionAuth(),
		Handler: func(ctx context.Context, req *connectionReq) (*keeperSharedFoldersRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			folders, err := h.lookups.ListKeeperSharedFolders(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			res := keeperSharedFoldersRes{SharedFolders: make([]keeperSharedFolder, 0, len(folders))}
			for _, folder := range folders {
				res.SharedFolders = append(res.SharedFolders, keeperSharedFolder{UID: folder.UID, Name: folder.Name})
			}
			return &res, nil
		},
	})
}
