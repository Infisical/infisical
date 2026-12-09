import { Card } from "@infisical/cipher/ui/card";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { RowLink } from "@infisical/cipher/ui/row-link";

import { ProviderLabel } from "../../components/provider-label";
import {
  type ConnectedResource,
  useGatewayResourceRows
} from "../../networking/connected-resources";

export const ConnectedResourcesCard = ({ gatewayId }: { gatewayId: string }) => {
  const { rows, isPending } = useGatewayResourceRows(gatewayId);

  const columns: DataTableColumn<ConnectedResource>[] = [
    {
      id: "name",
      header: "Name",
      primary: true,
      grow: true,
      render: (row) => <RowLink link={row.link}>{row.name}</RowLink>
    },
    {
      id: "type",
      header: "Type",
      render: (row) => <ProviderLabel provider={{ name: row.type, image: row.image }} />
    },
    { id: "location", header: "Location", render: (row) => row.location }
  ];

  return (
    <Card variant="framed" title="Connected resources" flush>
      <DataTable
        label="Connected resources"
        rows={rows}
        columns={columns}
        loading={isPending}
        getRowId={(row) => row.id}
        rowLabel={(row) => row.name}
        empty={<EmptyState size="sm" media="bare" icon="link" title="No connected resources" />}
      />
    </Card>
  );
};
