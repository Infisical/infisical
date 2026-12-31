// A data source as its provider sees it: what a provider call needs, with the decrypted connection to make it with.
export type TConnectedDataSource<TConfig, TConnection> = {
  id: string;
  name: string;
  config: TConfig;
  connection: TConnection;
};
