import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from "@app/components/v3";
import { PkiSync, TPkiSync } from "@app/hooks/api/pkiSyncs";

type Props = {
  pkiSync: TPkiSync;
};

export const PkiSyncIisBindingsSection = ({ pkiSync }: Props) => {
  if (pkiSync.destination !== PkiSync.WindowsCertificateStore) return null;
  const bindings = pkiSync.syncOptions.iisBindings ?? [];
  if (!bindings.length) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle>IIS Bindings</CardTitle>
        <CardDescription>The HTTPS bindings this sync serves its certificate on.</CardDescription>
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Site</TableHead>
              <TableHead>IP Address</TableHead>
              <TableHead>Port</TableHead>
              <TableHead className="w-full">Hostname</TableHead>
              <TableHead>SNI</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {bindings.map((binding) => (
              <TableRow
                key={`${binding.siteName}-${binding.ipAddress}-${binding.port}-${binding.hostname}`}
              >
                <TableCell>
                  <div className="w-max max-w-64 wrap-anywhere whitespace-normal">
                    {binding.siteName}
                  </div>
                </TableCell>
                <TableCell className="font-mono">{binding.ipAddress}</TableCell>
                <TableCell className="font-mono">{binding.port}</TableCell>
                <TableCell>
                  <div className="w-max max-w-md wrap-anywhere whitespace-normal">
                    {binding.hostname || <span className="text-muted">Any hostname</span>}
                  </div>
                </TableCell>
                <TableCell>{binding.sni ? "On" : "Off"}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
};
