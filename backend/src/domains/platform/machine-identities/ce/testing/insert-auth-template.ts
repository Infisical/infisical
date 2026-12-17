import { TableName } from "@app/db/schemas";
import { randomId, TIntegration } from "@app/domains/lib/testing/integration";

// An auth template row for the configs a Postgres test links, in a new org. Its fields are never read here.
export const insertAuthTemplate = async (h: TIntegration, authMethod: string): Promise<string> => {
  const org = await h.factories.organization();
  const [template] = (await h
    .db(TableName.IdentityAuthTemplate)
    .insert({
      orgId: org.id,
      name: `template-${randomId()}`,
      authMethod,
      templateFields: Buffer.from("fields")
    } as never)
    .returning("id")) as { id: string }[];
  return template.id;
};
