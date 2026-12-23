import {
  isArrayLiteralExpression,
  isArrowFunction,
  isAsExpression,
  isAwaitExpression,
  isBinaryExpression,
  isBindingElement,
  isBlock,
  isCallExpression,
  isComputedPropertyName,
  isConditionalExpression,
  isElementAccessExpression,
  isEnumMember,
  isFunctionDeclaration,
  isFunctionExpression,
  isIdentifier,
  isMethodDeclaration,
  isNonNullExpression,
  isNoSubstitutionTemplateLiteral,
  isNumericLiteral,
  isObjectLiteralExpression,
  isOmittedExpression,
  isParameterDeclaration,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isReturnStatement,
  isSatisfiesExpression,
  isShorthandPropertyAssignment,
  isSpreadAssignment,
  isSpreadElement,
  isStringLiteral,
  isTemplateExpression,
  isVariableDeclaration,
  SyntaxKind
} from "typescript/unstable/ast";
import type {
  ArrowFunction,
  BindingElement,
  BindingPattern,
  Block,
  CallExpression,
  Expression,
  FunctionDeclaration,
  FunctionExpression,
  Identifier,
  MethodDeclaration,
  Node,
  ObjectLiteralExpression,
  ParameterDeclaration,
  PropertyName
} from "typescript/unstable/ast";
import { SymbolFlags } from "typescript/unstable/sync";
import type { Project, Symbol as TsSymbol, Type } from "typescript/unstable/sync";

export type FunctionNode =
  | ArrowFunction
  | FunctionExpression
  | FunctionDeclaration
  | MethodDeclaration;

/** A part of a string that is only known when the code runs, with its possible values when its type lists them. */
export type Hole = { hole: string; options?: readonly string[] };
export type Parts = readonly (string | Hole)[];

export type Env = ReadonlyMap<Node, readonly Value[]>;
type Lazy = { node: Node; env: Env } | { values: readonly Value[]; node: Node };

export type ObjectValue = { kind: "object"; props: ReadonlyMap<string, readonly Lazy[]> };
export type FunctionValue = { kind: "function"; node: FunctionNode; env: Env };

/** What an expression can evaluate to without running it. An expression has one value per branch. */
export type Value =
  | { kind: "string"; parts: Parts; enumMember?: string }
  | { kind: "literal"; value: number | boolean | null | undefined }
  | ObjectValue
  | { kind: "array"; items: readonly Value[] }
  | FunctionValue
  /** A Fastify server, with the prefix its routes are registered under. */
  | { kind: "server"; prefix: Parts }
  /** Chosen by whoever calls the function under analysis. */
  | { kind: "caller"; node: Node }
  | { kind: "unknown"; node: Node };

const MAX_VALUES = 64;
const MAX_CALL_DEPTH = 24;
const MAX_NESTING = 200;

export const EMPTY_ENV: Env = new Map();

export const isFunctionNode = (node: Node): node is FunctionNode =>
  isArrowFunction(node) ||
  isFunctionExpression(node) ||
  isFunctionDeclaration(node) ||
  isMethodDeclaration(node);

export const unwrap = (node: Node): Node => {
  let current = node;
  while (
    isParenthesizedExpression(current) ||
    isAsExpression(current) ||
    isSatisfiesExpression(current) ||
    isNonNullExpression(current) ||
    isAwaitExpression(current)
  )
    current = current.expression;
  return current;
};

/** The last name of a call's target: `get` for both `get()` and `client.get()`. */
export const calleeName = (call: CallExpression) => {
  const callee = unwrap(call.expression);
  if (isIdentifier(callee)) return callee.text;
  return isPropertyAccessExpression(callee) ? callee.name.text : undefined;
};

/** Visits every node below and including `root`; returning false skips a node's children. */
export const walk = (root: Node, visit: (node: Node) => boolean | void) => {
  if (visit(root) === false) return;
  root.forEachChild((child) => {
    walk(child, visit);
  });
};

export const textOf = (value: Value) =>
  value.kind === "string" && value.parts.every((part) => typeof part === "string")
    ? value.parts.join("")
    : undefined;

export const joinParts = (left: Parts, right: Parts): Parts => {
  const last = left.at(-1);
  const [first, ...rest] = right;
  return typeof last === "string" && typeof first === "string"
    ? [...left.slice(0, -1), last + first, ...rest]
    : [...left, ...right];
};

const isNullish = (value: Value) =>
  value.kind === "literal" && (value.value === null || value.value === undefined);
const isFalsy = (value: Value) =>
  (value.kind === "literal" && !value.value) || textOf(value) === "";
const UNDEFINED: Value = { kind: "literal", value: undefined };

/** Finds declarations the types alone cannot reach, such as the live side of an adapter. */
export type FindImplementations = (
  evaluator: Evaluator,
  declaration: Node,
  access: Node
) => readonly Node[];

/** Arguments for a function that a library calls, so their values are never in the source. */
export const runtimeArguments = (fn: FunctionValue): Value[][] =>
  fn.node.parameters.map((node) => [{ kind: "unknown", node }]);

export class Evaluator {
  private readonly symbols = new Map<Node, Node | undefined>();
  private readonly active = new Map<FunctionNode, number>();
  private depth = 0;
  private nesting = 0;

  constructor(
    readonly project: Project,
    private readonly findImplementations: FindImplementations
  ) {}

  private resolveSymbol(node: Node): TsSymbol | undefined {
    const { checker } = this.project;
    const symbol =
      node.parent && isShorthandPropertyAssignment(node.parent)
        ? checker.getShorthandAssignmentValueSymbol(node.parent)
        : checker.getSymbolAtLocation(node);
    // oxlint-disable-next-line no-bitwise
    const isAlias = symbol && (symbol.flags & SymbolFlags.Alias) !== 0;
    return isAlias ? checker.getAliasedSymbol(symbol) : symbol;
  }

  declarationOfSymbol(symbol: TsSymbol | undefined): Node | undefined {
    return (symbol?.valueDeclaration ?? symbol?.declarations[0])?.resolve(this.project);
  }

  /** The node that declares what a name refers to, through imports and re-exports. */
  declarationOf(name: Node): Node | undefined {
    if (!this.symbols.has(name))
      this.symbols.set(name, this.declarationOfSymbol(this.resolveSymbol(name)));
    return this.symbols.get(name);
  }

  typeOf(node: Node): Type | undefined {
    return this.project.checker.getTypeAtLocation(node);
  }

  /** Whether the type of a spread value lets its author set `name`. */
  typeAllows(node: Node, name: string) {
    const type = this.typeOf(node);
    if (!type) return false;
    const { checker } = this.project;
    const present = checker.getNonNullableType(type) ?? type;
    const branches = present.isUnionType() ? (present.getTypes() ?? [present]) : [present];
    return branches.some((branch) => {
      const property = checker.getPropertyOfType(branch, name);
      if (!property) return false;
      const propertyType = checker.getTypeOfSymbol(property);
      return !propertyType || checker.typeToString(propertyType) !== "undefined";
    });
  }

  private hole(node: Node): Hole {
    const name =
      node
        .getText()
        .replace(/\?\./g, ".")
        .match(/([A-Za-z_$][\w$]*)\W*$/)?.[1] ?? "value";
    const type = this.typeOf(node);
    const members = (type?.isUnionType() ? type.getTypes() : type && [type]) ?? [];
    const options = members.flatMap((member) =>
      member.isStringLiteralType() ? [String(member.value)] : []
    );
    return members.length && options.length === members.length
      ? { hole: name, options }
      : { hole: name };
  }

  /** Reads a value as text, leaving a hole where the code decides it at run time. */
  toParts(value: Value, node: Node): Parts {
    if (value.kind === "string") return value.parts;
    if (value.kind === "literal") return [String(value.value)];
    return [this.hole(node)];
  }

  force(lazy: Lazy): readonly Value[] {
    return "values" in lazy ? lazy.values : this.evaluate(lazy.node, lazy.env);
  }

  property(value: Value, name: string, node: Node): readonly Value[] {
    if (value.kind === "object")
      return (
        value.props.get(name)?.flatMap((lazy) => this.force(lazy)) ??
        (value.props.has("...") ? [{ kind: "caller", node }] : [UNDEFINED])
      );
    if (value.kind === "caller") return [{ kind: "caller", node }];
    if (isNullish(value)) return [UNDEFINED];
    return [{ kind: "unknown", node }];
  }

  private propertyName(name: PropertyName, env: Env): string | undefined {
    if (isComputedPropertyName(name)) {
      const [value] = this.evaluate(name.expression, env);
      return value && textOf(value);
    }
    return "text" in name ? String(name.text) : undefined;
  }

  private evaluateObject(node: ObjectLiteralExpression, env: Env): ObjectValue {
    const props = new Map<string, readonly Lazy[]>();
    const addMaybe = (name: string, lazies: readonly Lazy[]) =>
      props.set(name, [...(props.get(name) ?? []), ...lazies]);
    node.properties.forEach((property) => {
      if (isSpreadAssignment(property)) {
        const values = this.evaluate(property.expression, env);
        values.forEach((value) => {
          if (value.kind === "object") {
            value.props.forEach((lazies, name) => {
              if (values.length === 1 && name !== "...") props.set(name, lazies);
              else addMaybe(name, lazies);
            });
          } else if (value.kind === "caller" || value.kind === "unknown") {
            const open: Lazy = {
              node: property,
              values: [{ kind: value.kind, node: property.expression }]
            };
            addMaybe("...", [open]);
            ["queryFn", "refetchInterval"].forEach((name) => {
              if (this.typeAllows(property.expression, name)) addMaybe(name, [open]);
            });
          }
        });
        return;
      }
      const name = property.name && this.propertyName(property.name, env);
      if (name === undefined) return;
      if (isPropertyAssignment(property)) props.set(name, [{ node: property.initializer, env }]);
      else if (isShorthandPropertyAssignment(property))
        props.set(name, [{ node: property.name, env }]);
      else if (isMethodDeclaration(property))
        props.set(name, [{ node: property, values: [{ kind: "function", node: property, env }] }]);
    });
    return { kind: "object", props };
  }

  private evaluateBinding(element: BindingElement, env: Env): readonly Value[] {
    const pattern = element.parent as BindingPattern;
    const owner = pattern.parent;
    const source = isBindingElement(owner)
      ? this.evaluateBinding(owner, env)
      : this.evaluateDeclaration(owner, env, owner);
    if (element.dotDotDotToken) {
      const taken = new Set(
        pattern.elements.flatMap((sibling) =>
          sibling !== element && isBindingElement(sibling)
            ? [(sibling.propertyName ?? sibling.name)?.getText() ?? ""]
            : []
        )
      );
      return source.map((value) =>
        value.kind === "object"
          ? {
              kind: "object",
              props: new Map([...value.props].filter(([name]) => !taken.has(name)))
            }
          : value
      );
    }
    const values =
      pattern.kind === SyntaxKind.ArrayBindingPattern
        ? source.map((value): Value => {
            const index = pattern.elements.findIndex((sibling) => sibling === element);
            return value.kind === "array"
              ? (value.items[index] ?? UNDEFINED)
              : { kind: value.kind === "caller" ? "caller" : "unknown", node: element };
          })
        : source.flatMap((value) =>
            this.property(value, (element.propertyName ?? element.name)?.getText() ?? "", element)
          );
    if (!element.initializer) return values;
    const known = values.filter(
      (value) => !(value.kind === "literal" && value.value === undefined)
    );
    const settled = known.length === values.length && known.every((v) => v.kind !== "caller");
    return settled ? known : [...known, ...this.evaluate(element.initializer, env)];
  }

  private evaluateDeclaration(declaration: Node, env: Env, access: Node): readonly Value[] {
    const bound = env.get(declaration);
    if (bound) return bound;
    if (isFunctionNode(declaration)) return [{ kind: "function", node: declaration, env }];
    if (isVariableDeclaration(declaration))
      return declaration.initializer
        ? this.evaluate(declaration.initializer, env)
        : [{ kind: "unknown", node: access }];
    if (isParameterDeclaration(declaration))
      return [
        { kind: "caller", node: access },
        ...(declaration.initializer ? this.evaluate(declaration.initializer, env) : [])
      ];
    if (isBindingElement(declaration)) return this.evaluateBinding(declaration, env);
    if (isPropertyAssignment(declaration)) return this.evaluate(declaration.initializer, env);
    if (isShorthandPropertyAssignment(declaration)) return this.evaluate(declaration.name, env);
    if (isEnumMember(declaration)) {
      const [value] = declaration.initializer ? this.evaluate(declaration.initializer, env) : [];
      return value?.kind === "string"
        ? [{ ...value, enumMember: declaration.name.getText() }]
        : [{ kind: "unknown", node: access }];
    }
    const implementations = this.findImplementations(this, declaration, access).filter(
      (node) => node !== declaration
    );
    return implementations.length
      ? implementations.flatMap((node) => this.evaluateDeclaration(node, EMPTY_ENV, access))
      : [{ kind: "unknown", node: access }];
  }

  private evaluateIdentifier(node: Identifier, env: Env): readonly Value[] {
    if (node.text === "undefined") return [UNDEFINED];
    const declaration = this.declarationOf(node);
    return declaration
      ? this.evaluateDeclaration(declaration, env, node)
      : [{ kind: "unknown", node }];
  }

  private evaluateMember(node: Node, object: Node, name: string, env: Env): readonly Value[] {
    const known = this.evaluate(object, env).flatMap((value) => {
      const [first, ...rest] = this.property(value, name, node);
      return first && !(value.kind === "unknown" && first.kind === "unknown")
        ? [first, ...rest]
        : [];
    });
    if (known.length && known.some((value) => value.kind !== "caller")) return known;
    const declaration = this.declarationOf(isPropertyAccessExpression(node) ? node.name : node);
    if (declaration) {
      const values = this.evaluateDeclaration(declaration, EMPTY_ENV, node);
      if (values.some((value) => value.kind !== "unknown")) return values;
    } else {
      const implementations = this.findImplementations(this, node, node);
      if (implementations.length)
        return implementations.flatMap((found) => this.evaluateDeclaration(found, EMPTY_ENV, node));
    }
    return known.length ? known : [{ kind: "unknown", node }];
  }

  private evaluateBuiltIn(node: CallExpression, env: Env): readonly Value[] | undefined {
    const callee = unwrap(node.expression);
    const name = calleeName(node);
    const [first, second] = node.arguments;
    if (isPropertyAccessExpression(callee)) {
      const target = callee.expression.getText();
      if (target === "Object" && first && (name === "entries" || name === "values")) {
        return this.evaluate(first, env).map((value): Value => {
          if (value.kind !== "object" || value.props.has("...")) return { kind: "unknown", node };
          return {
            kind: "array",
            items: [...value.props].flatMap(([key, lazies]) =>
              lazies
                .flatMap((lazy) => this.force(lazy))
                .map((item): Value =>
                  name === "values"
                    ? item
                    : { kind: "array", items: [{ kind: "string", parts: [key] }, item] }
                )
            )
          };
        });
      }
      if ((name === "map" || name === "flatMap") && first) {
        const mappers = this.functionsIn(first, env);
        if (!mappers.length) return undefined;
        return this.evaluate(callee.expression, env).map((list) => ({
          kind: "array",
          items: (list.kind === "array"
            ? list.items
            : [{ kind: "unknown", node: callee.expression } as const]
          ).flatMap((item) => mappers.flatMap((mapper) => this.call(mapper, [[item]])))
        }));
      }
      return undefined;
    }
    if (name === "withRoutePrefix" && first && second)
      return this.evaluate(first, env).flatMap((server) =>
        server.kind === "server"
          ? this.evaluate(second, env).map((prefix): Value => ({
              kind: "server",
              prefix: joinParts(server.prefix, this.toParts(prefix, second))
            }))
          : [{ kind: "unknown", node }]
      );
    if (
      (name === "queryOptions" || name === "infiniteQueryOptions" || name === "useCallback") &&
      first
    )
      return this.evaluate(first, env);
    if ((name === "encodeURIComponent" || name === "String") && first)
      return this.evaluate(first, env).map((value) =>
        value.kind === "string" ? value : { kind: "string", parts: this.toParts(value, first) }
      );
    if (name === "useMemo" && first)
      return this.functionsIn(first, env).flatMap((fn) => this.call(fn, []));
    return undefined;
  }

  functionsIn(node: Node, env: Env): FunctionValue[] {
    return this.evaluate(node, env).filter((value) => value.kind === "function");
  }

  /** The functions a call can run, when the source shows them. */
  calledFunctions(node: CallExpression, env: Env): FunctionValue[] {
    return this.functionsIn(node.expression, env);
  }

  argumentsOf(node: CallExpression, env: Env): Value[][] {
    return node.arguments.map((argument) => [
      ...this.evaluate(isSpreadElement(argument) ? argument.expression : argument, env)
    ]);
  }

  bind(fn: FunctionValue, args: readonly (readonly Value[])[]): Env {
    const env = new Map(fn.env);
    fn.node.parameters.forEach((parameter: ParameterDeclaration, index: number) => {
      const given = args[index]?.some((v) => v.kind !== "literal" || v.value !== undefined)
        ? args[index]
        : undefined;
      env.set(
        parameter,
        given ??
          (parameter.initializer ? this.evaluate(parameter.initializer, fn.env) : [UNDEFINED])
      );
    });
    return env;
  }

  /** What a function can return for these arguments. */
  call(fn: FunctionValue, args: readonly (readonly Value[])[]): readonly Value[] {
    const running = this.active.get(fn.node) ?? 0;
    if (running > 1 || this.depth > MAX_CALL_DEPTH || !fn.node.body)
      return [{ kind: "unknown", node: fn.node }];
    this.active.set(fn.node, running + 1);
    this.depth += 1;
    try {
      const env = this.bind(fn, args);
      const body = fn.node.body as Expression | Block;
      if (!isBlock(body)) return this.evaluate(body, env);
      const returned: Value[] = [];
      walk(body, (node) => {
        if (isFunctionNode(node)) return false;
        if (isReturnStatement(node))
          returned.push(...(node.expression ? this.evaluate(node.expression, env) : [UNDEFINED]));
        return undefined;
      });
      return returned.slice(0, MAX_VALUES);
    } finally {
      this.active.set(fn.node, running);
      this.depth -= 1;
    }
  }

  evaluate(expression: Node, env: Env): readonly Value[] {
    const node = unwrap(expression);
    if (this.nesting > MAX_NESTING) return [{ kind: "unknown", node }];
    this.nesting += 1;
    try {
      return this.evaluateNode(node, env);
    } finally {
      this.nesting -= 1;
    }
  }

  private evaluateNode(node: Node, env: Env): readonly Value[] {
    if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node))
      return [{ kind: "string", parts: [node.text] }];
    if (isNumericLiteral(node)) return [{ kind: "literal", value: Number(node.text) }];
    if (node.kind === SyntaxKind.TrueKeyword) return [{ kind: "literal", value: true }];
    if (node.kind === SyntaxKind.FalseKeyword) return [{ kind: "literal", value: false }];
    if (node.kind === SyntaxKind.NullKeyword) return [{ kind: "literal", value: null }];
    if (isIdentifier(node)) return this.evaluateIdentifier(node, env);
    if (isFunctionNode(node)) return [{ kind: "function", node, env }];
    if (isObjectLiteralExpression(node)) return [this.evaluateObject(node, env)];
    if (isArrayLiteralExpression(node))
      return [
        {
          kind: "array",
          items: node.elements.flatMap((element): readonly Value[] => {
            if (isOmittedExpression(element)) return [UNDEFINED];
            if (!isSpreadElement(element)) return this.evaluate(element, env).slice(0, 1);
            return this.evaluate(element.expression, env).flatMap((value) =>
              value.kind === "array" ? value.items : [value]
            );
          })
        }
      ];
    if (isTemplateExpression(node))
      return node.templateSpans.reduce<readonly Value[]>(
        (prefixes, span) => {
          const values = this.evaluate(span.expression, env);
          return prefixes
            .flatMap((prefix) =>
              values.map((value): Value => ({
                kind: "string",
                parts: joinParts(
                  joinParts(
                    prefix.kind === "string" ? prefix.parts : [],
                    this.toParts(value, span.expression)
                  ),
                  [span.literal.text]
                )
              }))
            )
            .slice(0, MAX_VALUES);
        },
        [{ kind: "string", parts: [node.head.text] }]
      );
    if (isConditionalExpression(node))
      return [...this.evaluate(node.whenTrue, env), ...this.evaluate(node.whenFalse, env)];
    if (isBinaryExpression(node)) {
      const operator = node.operatorToken.kind;
      if (
        operator === SyntaxKind.QuestionQuestionToken ||
        operator === SyntaxKind.BarBarToken ||
        operator === SyntaxKind.AmpersandAmpersandToken
      ) {
        const left = this.evaluate(node.left, env);
        if (operator === SyntaxKind.AmpersandAmpersandToken)
          return left.length && left.every(isFalsy)
            ? left
            : [UNDEFINED, ...this.evaluate(node.right, env)];
        const skips = operator === SyntaxKind.QuestionQuestionToken ? isNullish : isFalsy;
        const kept = left.filter((value) => !skips(value));
        const settled =
          kept.length === left.length &&
          kept.every((value) => value.kind !== "caller" && value.kind !== "unknown");
        return settled ? kept : [...kept, ...this.evaluate(node.right, env)];
      }
      if (operator === SyntaxKind.PlusToken) {
        const left = this.evaluate(node.left, env);
        const right = this.evaluate(node.right, env);
        if ([...left, ...right].some((value) => value.kind === "string"))
          return left
            .flatMap((l) =>
              right.map((r): Value => ({
                kind: "string",
                parts: joinParts(this.toParts(l, node.left), this.toParts(r, node.right))
              }))
            )
            .slice(0, MAX_VALUES);
      }
      return [{ kind: "unknown", node }];
    }
    if (isPropertyAccessExpression(node))
      return this.evaluateMember(node, node.expression, node.name.text, env);
    if (isElementAccessExpression(node)) {
      const keys = this.evaluate(node.argumentExpression, env);
      const key = keys.length === 1 ? textOf(keys[0]) : undefined;
      if (key !== undefined) return this.evaluateMember(node, node.expression, key, env);
      const entries = this.evaluate(node.expression, env).flatMap((value) =>
        value.kind === "object" && !value.props.has("...")
          ? [...value.props.values()].flat().flatMap((lazy) => this.force(lazy))
          : []
      );
      return entries.length && entries.length <= MAX_VALUES ? entries : [{ kind: "unknown", node }];
    }
    if (isCallExpression(node)) {
      const builtIn = this.evaluateBuiltIn(node, env);
      if (builtIn) return builtIn;
      const callees = this.evaluate(node.expression, env);
      const values = callees.flatMap((callee): readonly Value[] => {
        if (callee.kind === "function") return this.call(callee, this.argumentsOf(node, env));
        return callee.kind === "caller" ? [{ kind: "caller", node }] : [];
      });
      return values.length ? values : [{ kind: "unknown", node }];
    }
    return [{ kind: "unknown", node }];
  }
}
