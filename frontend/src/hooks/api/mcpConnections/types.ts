export type TMcpConnection = {
  id: string;
  clientId: string | null;
  clientName: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string;
  isOrgMember: boolean;
  user: {
    id: string;
    email?: string | null;
    username: string;
    firstName?: string | null;
    lastName?: string | null;
  };
};

export type TListMcpConnectionsDTO = {
  orgId: string;
  offset: number;
  limit: number;
  search?: string;
};

export type TRevokeMcpConnectionDTO = {
  orgId: string;
  connectionId: string;
};
