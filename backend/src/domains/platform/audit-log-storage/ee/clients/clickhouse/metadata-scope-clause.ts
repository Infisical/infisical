import type { TMetadataMatcher, TMetadataScope } from "../../../ce/services/dependencies";

type TCompiled = { clause: string; params: Record<string, string | string[]> };

// Keys are code constants (see TMetadataMatcher), so they are inlined; values are always bound, under `param`.
const compileMatcher = (matcher: TMetadataMatcher, param: string): TCompiled => {
  switch (matcher.kind) {
    case "value": {
      const match = `JSONExtractString(eventMetadata, '${matcher.key}') IN ({${param}:Array(String)})`;
      if (!matcher.withoutKeys?.length) return { clause: match, params: { [param]: matcher.values } };
      const absent = matcher.withoutKeys.map((key) => `NOT JSONHas(eventMetadata, '${key}')`);
      return {
        clause: `(${[`JSONHas(eventMetadata, '${matcher.key}')`, ...absent, match].join(" AND ")})`,
        params: { [param]: matcher.values }
      };
    }
    case "list":
      return {
        clause: `hasAny(JSONExtract(eventMetadata, '${matcher.key}', 'Array(String)'), {${param}:Array(String)})`,
        params: { [param]: matcher.values }
      };
    case "objectList":
      return {
        clause: `arrayExists(x -> JSONExtractString(x, '${matcher.field}') IN ({${param}:Array(String)}), JSONExtractArrayRaw(eventMetadata, '${matcher.key}'))`,
        params: { [param]: matcher.values }
      };
    case "caseInsensitiveValue":
      return {
        clause: `lowerUTF8(JSONExtractString(eventMetadata, '${matcher.key}')) = {${param}:String}`,
        params: { [param]: matcher.value }
      };
    case "caseInsensitiveObjectList":
      return {
        clause: `arrayExists(x -> lowerUTF8(JSONExtractString(x, '${matcher.field}')) = {${param}:String}, JSONExtractArrayRaw(eventMetadata, '${matcher.key}'))`,
        params: { [param]: matcher.value }
      };
    case "withoutKeys":
      return {
        clause: `(${matcher.keys.map((key) => `NOT JSONHas(eventMetadata, '${key}')`).join(" AND ")})`,
        params: {}
      };
    default: {
      const unknownMatcher: never = matcher;
      throw new Error(`Unknown metadata matcher ${JSON.stringify(unknownMatcher)}`);
    }
  }
};

// One WHERE condition on the audit log table for a scope: any of its matchers. A scope without matchers matches
// nothing. `paramPrefix` keeps the parameter names of several scopes in one query apart.
export const compileMetadataScope = (scope: TMetadataScope, paramPrefix: string): TCompiled => {
  if (!scope.anyOf.length) return { clause: "1 = 0", params: {} };
  const compiled = scope.anyOf.map((matcher, index) => compileMatcher(matcher, `${paramPrefix}${index}`));
  return {
    clause: `(${compiled.map(({ clause }) => clause).join(" OR ")})`,
    params: Object.assign({}, ...compiled.map(({ params }) => params)) as TCompiled["params"]
  };
};
