export type TGitHubIacConnectionRepository = {
  id: number;
  // owner/name
  name: string;
};

export type TGitHubIacConnectionListRepositoriesResponse = {
  repositories: TGitHubIacConnectionRepository[];
};

export type TGitHubIacConnectionBranch = {
  name: string;
};

export type TGitHubIacConnectionListBranchesResponse = {
  branches: TGitHubIacConnectionBranch[];
};
