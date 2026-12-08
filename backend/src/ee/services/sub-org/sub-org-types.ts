import { TActorContext } from "@app/domains/lib/actor-context";

export type TCreateSubOrgDTO = {
  name: string;
  slug?: string;
  actor: TActorContext;
};

export type TDeleteSubOrgDTO = {
  subOrgId: string;
  actor: TActorContext;
};
