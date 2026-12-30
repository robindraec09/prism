/**
 * The reference API server's GraphQL endpoint (P1-47): a small GraphQL implementation on Node
 * built-ins, enough for a client's tests (API-5). Supported: queries and mutations, named and
 * anonymous operations, `operationName`, variables with defaults and input coercion, aliases,
 * arguments of every literal kind, fragments and inline fragments, `@include` and `@skip`,
 * `__typename`, validation errors with locations, field errors with paths and null
 * propagation. Not supported: subscriptions, introspection (`__schema`, `__type`; the SDL is
 * served at `GET /graphql/schema.graphql` instead), interfaces and unions, custom directives.
 *
 * Errors follow the GraphQL spec (October 2021) §7.1.2: `message`, `locations` (1-based line
 * and column) and, for field errors, `path`; `extensions.code` says what went wrong.
 */
import type { Principal } from './auth.ts';
import {
  checkOrderInput,
  OrderInputError,
  OrderStateError,
  type Order,
  type OrderState,
  type OrderStore,
} from './orders.ts';

// ---------------------------------------------------------------------------------------------
// Lexer and parser
// ---------------------------------------------------------------------------------------------

/** A source position, 1-based. */
export interface Location {
  line: number;
  column: number;
}

/** A GraphQL error as sent in the `errors` array. */
export interface GraphQLError {
  message: string;
  locations?: Location[];
  path?: (string | number)[];
  extensions?: { code: string };
}

/** A syntax error found while parsing. */
export class GraphQLSyntaxError extends Error {
  readonly location: Location;
  constructor(message: string, location: Location) {
    super(`Syntax Error: ${message}`);
    this.name = 'GraphQLSyntaxError';
    this.location = location;
  }
}

type TokenKind = 'punct' | 'name' | 'int' | 'float' | 'string' | 'eof';

interface Token {
  kind: TokenKind;
  value: string;
  start: number;
}

const PUNCTUATORS = '!$&():=@[]{}|';

function locate(source: string, offset: number): Location {
  let line = 1;
  let column = 1;
  for (let i = 0; i < offset && i < source.length; i++) {
    if (source[i] === '\n') {
      line++;
      column = 1;
    } else {
      column++;
    }
  }
  return { line, column };
}

function readString(source: string, start: number): { value: string; end: number } {
  if (source.startsWith('"""', start)) {
    const close = source.indexOf('"""', start + 3);
    if (close === -1) throw new GraphQLSyntaxError('Unterminated string.', locate(source, start));
    const raw = source.slice(start + 3, close).replace(/\\"""/g, '"""');
    // Block string value (spec §2.9.4), simplified: common indentation and blank edge lines.
    const lines = raw.split(/\r\n|\n|\r/);
    let indent = Infinity;
    for (const line of lines.slice(1)) {
      const lead = line.length - line.trimStart().length;
      if (lead < line.length) indent = Math.min(indent, lead);
    }
    const trimmed = lines.map((line, i) =>
      i === 0 || indent === Infinity ? line : line.slice(indent),
    );
    while (trimmed.length > 0 && (trimmed[0] ?? '').trim() === '') trimmed.shift();
    while (trimmed.length > 0 && (trimmed[trimmed.length - 1] ?? '').trim() === '') trimmed.pop();
    return { value: trimmed.join('\n'), end: close + 3 };
  }
  let value = '';
  let i = start + 1;
  for (;;) {
    const ch = source[i];
    if (ch === undefined || ch === '\n' || ch === '\r') {
      throw new GraphQLSyntaxError('Unterminated string.', locate(source, start));
    }
    if (ch === '"') return { value, end: i + 1 };
    if (ch === '\\') {
      const esc = source[i + 1];
      const simple: Record<string, string> = {
        '"': '"',
        '\\': '\\',
        '/': '/',
        b: '\b',
        f: '\f',
        n: '\n',
        r: '\r',
        t: '\t',
      };
      if (esc !== undefined && simple[esc] !== undefined) {
        value += simple[esc];
        i += 2;
        continue;
      }
      const hex = source.slice(i + 2, i + 6);
      if (esc === 'u' && /^[0-9a-fA-F]{4}$/.test(hex)) {
        value += String.fromCharCode(parseInt(hex, 16));
        i += 6;
        continue;
      }
      throw new GraphQLSyntaxError('Invalid escape sequence in a string.', locate(source, i));
    }
    value += ch;
    i++;
  }
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i] as string;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === ',' || ch === '\uFEFF') {
      i++;
      continue;
    }
    if (ch === '#') {
      while (i < source.length && source[i] !== '\n' && source[i] !== '\r') i++;
      continue;
    }
    if (source.startsWith('...', i)) {
      tokens.push({ kind: 'punct', value: '...', start: i });
      i += 3;
      continue;
    }
    if (PUNCTUATORS.includes(ch)) {
      tokens.push({ kind: 'punct', value: ch, start: i });
      i++;
      continue;
    }
    const name = /^[_A-Za-z][_0-9A-Za-z]*/.exec(source.slice(i));
    if (name) {
      tokens.push({ kind: 'name', value: name[0], start: i });
      i += name[0].length;
      continue;
    }
    const num = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/.exec(source.slice(i));
    if (num) {
      const after = source[i + num[0].length];
      if (after !== undefined && /[_A-Za-z.]/.test(after)) {
        throw new GraphQLSyntaxError(`Invalid number "${num[0]}${after}".`, locate(source, i));
      }
      const isFloat = num[2] !== undefined || num[3] !== undefined;
      tokens.push({ kind: isFloat ? 'float' : 'int', value: num[0], start: i });
      i += num[0].length;
      continue;
    }
    if (ch === '"') {
      const { value, end } = readString(source, i);
      tokens.push({ kind: 'string', value, start: i });
      i = end;
      continue;
    }
    throw new GraphQLSyntaxError(`Unexpected character "${ch}".`, locate(source, i));
  }
  tokens.push({ kind: 'eof', value: '', start: source.length });
  return tokens;
}

/** A type reference such as `[Order!]!`. */
export type TypeRef =
  | { kind: 'named'; name: string }
  | { kind: 'list'; of: TypeRef }
  | { kind: 'nonNull'; of: TypeRef };

/** A literal or variable in a query. */
export type ValueNode =
  | { kind: 'variable'; name: string; start: number }
  | { kind: 'int' | 'float' | 'string' | 'boolean' | 'enum'; value: string; start: number }
  | { kind: 'null'; start: number }
  | { kind: 'list'; values: ValueNode[]; start: number }
  | { kind: 'object'; fields: { name: string; value: ValueNode }[]; start: number };

interface Directive {
  name: string;
  args: Argument[];
  start: number;
}

interface Argument {
  name: string;
  value: ValueNode;
  start: number;
}

interface FieldNode {
  kind: 'field';
  alias: string | undefined;
  name: string;
  args: Argument[];
  directives: Directive[];
  selections: Selection[] | undefined;
  start: number;
}

interface FragmentSpread {
  kind: 'spread';
  name: string;
  directives: Directive[];
  start: number;
}

interface InlineFragment {
  kind: 'inline';
  typeCondition: string | undefined;
  directives: Directive[];
  selections: Selection[];
  start: number;
}

type Selection = FieldNode | FragmentSpread | InlineFragment;

interface VariableDefinition {
  name: string;
  type: TypeRef;
  defaultValue: ValueNode | undefined;
  start: number;
}

interface OperationNode {
  kind: 'operation';
  operation: 'query' | 'mutation' | 'subscription';
  name: string | undefined;
  variables: VariableDefinition[];
  selections: Selection[];
  start: number;
}

interface FragmentNode {
  kind: 'fragment';
  name: string;
  typeCondition: string;
  selections: Selection[];
  start: number;
}

/** A parsed GraphQL document. */
export interface DocumentNode {
  source: string;
  operations: OperationNode[];
  fragments: Map<string, FragmentNode>;
}

class Parser {
  readonly #source: string;
  readonly #tokens: Token[];
  #pos = 0;

  constructor(source: string) {
    this.#source = source;
    this.#tokens = tokenize(source);
  }

  get #token(): Token {
    return this.#tokens[this.#pos] as Token;
  }

  #fail(message: string, token = this.#token): never {
    throw new GraphQLSyntaxError(message, locate(this.#source, token.start));
  }

  #describe(token: Token): string {
    if (token.kind === 'eof') return '<EOF>';
    return token.kind === 'string' ? 'a string' : `"${token.value}"`;
  }

  #atEnd(): boolean {
    return this.#token.kind === 'eof';
  }

  #peek(value: string): boolean {
    const t = this.#token;
    return (t.kind === 'punct' || t.kind === 'name') && t.value === value;
  }

  #skip(value: string): boolean {
    if (this.#peek(value)) {
      this.#pos++;
      return true;
    }
    return false;
  }

  #expect(value: string): Token {
    const t = this.#token;
    if (!this.#peek(value)) this.#fail(`Expected "${value}", found ${this.#describe(t)}.`);
    this.#pos++;
    return t;
  }

  #name(): Token {
    const t = this.#token;
    if (t.kind !== 'name') this.#fail(`Expected a name, found ${this.#describe(t)}.`);
    this.#pos++;
    return t;
  }

  document(): DocumentNode {
    const operations: OperationNode[] = [];
    const fragments = new Map<string, FragmentNode>();
    if (this.#atEnd()) this.#fail('Unexpected <EOF>: the document is empty.');
    while (!this.#atEnd()) {
      if (this.#peek('{')) {
        const start = this.#token.start;
        operations.push({
          kind: 'operation',
          operation: 'query',
          name: undefined,
          variables: [],
          selections: this.#selectionSet(),
          start,
        });
      } else if (this.#peek('query') || this.#peek('mutation') || this.#peek('subscription')) {
        operations.push(this.#operation());
      } else if (this.#peek('fragment')) {
        const fragment = this.#fragment();
        fragments.set(fragment.name, fragment);
      } else {
        this.#fail(`Unexpected ${this.#describe(this.#token)}.`);
      }
    }
    return { source: this.#source, operations, fragments };
  }

  #operation(): OperationNode {
    const start = this.#token.start;
    const operation = this.#name().value as OperationNode['operation'];
    const name = this.#token.kind === 'name' ? this.#name().value : undefined;
    const variables: VariableDefinition[] = [];
    if (this.#skip('(')) {
      while (!this.#skip(')')) {
        const varStart = this.#expect('$').start;
        const varName = this.#name().value;
        this.#expect(':');
        const type = this.#type();
        const defaultValue = this.#skip('=') ? this.#value(true) : undefined;
        variables.push({ name: varName, type, defaultValue, start: varStart });
      }
    }
    this.#directives();
    return {
      kind: 'operation',
      operation,
      name,
      variables,
      selections: this.#selectionSet(),
      start,
    };
  }

  #fragment(): FragmentNode {
    const start = this.#expect('fragment').start;
    const name = this.#name();
    if (name.value === 'on') this.#fail('A fragment cannot be named "on".', name);
    this.#expect('on');
    const typeCondition = this.#name().value;
    this.#directives();
    return {
      kind: 'fragment',
      name: name.value,
      typeCondition,
      selections: this.#selectionSet(),
      start,
    };
  }

  #type(): TypeRef {
    let type: TypeRef;
    if (this.#skip('[')) {
      type = { kind: 'list', of: this.#type() };
      this.#expect(']');
    } else {
      type = { kind: 'named', name: this.#name().value };
    }
    return this.#skip('!') ? { kind: 'nonNull', of: type } : type;
  }

  #selectionSet(): Selection[] {
    this.#expect('{');
    const selections: Selection[] = [];
    while (!this.#skip('}')) {
      if (this.#atEnd()) this.#fail('Expected "}", found <EOF>.');
      selections.push(this.#selection());
    }
    if (selections.length === 0) this.#fail('A selection set cannot be empty.');
    return selections;
  }

  #selection(): Selection {
    const start = this.#token.start;
    if (this.#skip('...')) {
      if (this.#peek('on') || this.#peek('{') || this.#peek('@')) {
        const typeCondition = this.#skip('on') ? this.#name().value : undefined;
        const directives = this.#directives();
        return {
          kind: 'inline',
          typeCondition,
          directives,
          selections: this.#selectionSet(),
          start,
        };
      }
      const name = this.#name().value;
      return { kind: 'spread', name, directives: this.#directives(), start };
    }
    let name = this.#name().value;
    let alias: string | undefined;
    if (this.#skip(':')) {
      alias = name;
      name = this.#name().value;
    }
    const args = this.#arguments(false);
    const directives = this.#directives();
    const selections = this.#peek('{') ? this.#selectionSet() : undefined;
    return { kind: 'field', alias, name, args, directives, selections, start };
  }

  #arguments(isConst: boolean): Argument[] {
    const args: Argument[] = [];
    if (!this.#skip('(')) return args;
    while (!this.#skip(')')) {
      const name = this.#name();
      this.#expect(':');
      args.push({ name: name.value, value: this.#value(isConst), start: name.start });
    }
    return args;
  }

  #directives(): Directive[] {
    const out: Directive[] = [];
    while (this.#peek('@')) {
      const start = this.#expect('@').start;
      out.push({ name: this.#name().value, args: this.#arguments(false), start });
    }
    return out;
  }

  #value(isConst: boolean): ValueNode {
    const t = this.#token;
    const start = t.start;
    if (t.kind === 'punct' && t.value === '$') {
      if (isConst) this.#fail('A default value cannot use a variable.');
      this.#pos++;
      return { kind: 'variable', name: this.#name().value, start };
    }
    if (t.kind === 'punct' && t.value === '[') {
      this.#pos++;
      const values: ValueNode[] = [];
      while (!this.#skip(']')) values.push(this.#value(isConst));
      return { kind: 'list', values, start };
    }
    if (t.kind === 'punct' && t.value === '{') {
      this.#pos++;
      const fields: { name: string; value: ValueNode }[] = [];
      while (!this.#skip('}')) {
        const name = this.#name().value;
        this.#expect(':');
        fields.push({ name, value: this.#value(isConst) });
      }
      return { kind: 'object', fields, start };
    }
    this.#pos++;
    if (t.kind === 'int' || t.kind === 'float' || t.kind === 'string') {
      return { kind: t.kind, value: t.value, start };
    }
    if (t.kind === 'name') {
      if (t.value === 'true' || t.value === 'false')
        return { kind: 'boolean', value: t.value, start };
      if (t.value === 'null') return { kind: 'null', start };
      return { kind: 'enum', value: t.value, start };
    }
    this.#pos--;
    return this.#fail(`Unexpected ${this.#describe(t)}.`);
  }
}

/**
 * Parses a GraphQL document.
 *
 * @throws GraphQLSyntaxError
 */
export function parse(source: string): DocumentNode {
  return new Parser(source).document();
}

// ---------------------------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------------------------

/** What resolvers get. */
export interface GraphQLContext {
  orders: OrderStore;
  /** Who the request is authenticated as (session cookie or bearer token), if anyone. */
  principal: Principal | undefined;
}

type Resolver = (
  parent: Record<string, unknown>,
  args: Record<string, unknown>,
  context: GraphQLContext,
) => unknown;

interface ArgumentDef {
  type: string;
  defaultValue?: unknown;
}

interface FieldDef {
  type: string;
  description?: string;
  args?: Record<string, ArgumentDef>;
  resolve?: Resolver;
}

type TypeDef =
  | { kind: 'scalar'; name: string; description?: string }
  | { kind: 'object'; name: string; description?: string; fields: Record<string, FieldDef> }
  | { kind: 'enum'; name: string; description?: string; values: string[] }
  | { kind: 'input'; name: string; description?: string; fields: Record<string, ArgumentDef> };

/** An error a resolver throws: becomes a field error with this code. */
export class FieldError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'FieldError';
    this.code = code;
  }
}

const STATE_TO_ENUM: Record<OrderState, string> = {
  pending: 'PENDING',
  paid: 'PAID',
  cancelled: 'CANCELLED',
};
const ENUM_TO_STATE = Object.fromEntries(
  Object.entries(STATE_TO_ENUM).map(([state, value]) => [value, state]),
) as Record<string, OrderState>;

function gqlOrder(order: Order): Record<string, unknown> {
  return { ...order, state: STATE_TO_ENUM[order.state] };
}

function orderInput(input: unknown, partial: boolean): ReturnType<typeof checkOrderInput> {
  try {
    return checkOrderInput(input, partial);
  } catch (err) {
    if (err instanceof OrderInputError) throw new FieldError('BAD_USER_INPUT', err.message);
    throw err;
  }
}

function changeOrder(id: string, change: () => Order | undefined): Record<string, unknown> {
  let order: Order | undefined;
  try {
    order = change();
  } catch (err) {
    if (err instanceof OrderStateError) throw new FieldError('CONFLICT', err.message);
    throw err;
  }
  if (order === undefined) throw new FieldError('NOT_FOUND', `Order ${id} not found.`);
  return gqlOrder(order);
}

const TYPES: Record<string, TypeDef> = {
  ID: { kind: 'scalar', name: 'ID' },
  String: { kind: 'scalar', name: 'String' },
  Int: { kind: 'scalar', name: 'Int' },
  Float: { kind: 'scalar', name: 'Float' },
  Boolean: { kind: 'scalar', name: 'Boolean' },
  Query: {
    kind: 'object',
    name: 'Query',
    fields: {
      health: { type: 'String!', description: 'Always "ok".', resolve: () => 'ok' },
      order: {
        type: 'Order',
        description:
          'An order by id; null with a NOT_FOUND error when there is none. Counts as a read (a pending order is paid on its third read, as in the REST API).',
        args: { id: { type: 'ID!' } },
        resolve: (_p, args, ctx) => {
          const order = ctx.orders.read(String(args.id));
          if (order === undefined)
            throw new FieldError('NOT_FOUND', `Order ${String(args.id)} not found.`);
          return gqlOrder(order);
        },
      },
      orders: {
        type: '[Order!]!',
        description: 'Orders in creation order, optionally by state; `first` from 1 to 100.',
        args: { state: { type: 'OrderState' }, first: { type: 'Int', defaultValue: 50 } },
        resolve: (_p, args, ctx) => {
          const first = args.first as number | null;
          if (first !== null && (first < 1 || first > 100)) {
            throw new FieldError('BAD_USER_INPUT', '`first` must be from 1 to 100.');
          }
          const state =
            args.state === null || args.state === undefined
              ? undefined
              : ENUM_TO_STATE[String(args.state)];
          return ctx.orders.list(state, first ?? undefined).map(gqlOrder);
        },
      },
      me: {
        type: 'User',
        description:
          'The signed-in user (session cookie or bearer token); null with an UNAUTHENTICATED error otherwise.',
        resolve: (_p, _a, ctx) => {
          if (ctx.principal === undefined) {
            throw new FieldError(
              'UNAUTHENTICATED',
              'Sign in with POST /login or send a bearer token.',
            );
          }
          return { username: ctx.principal.username };
        },
      },
      failing: {
        type: 'String',
        description: 'Always fails with a FAILING_FIELD error, for tests of partial data.',
        resolve: () => {
          throw new FieldError('FAILING_FIELD', 'This field always fails.');
        },
      },
    },
  },
  Mutation: {
    kind: 'object',
    name: 'Mutation',
    fields: {
      createOrder: {
        type: 'Order!',
        description: 'Creates a pending order.',
        args: { input: { type: 'CreateOrderInput!' } },
        resolve: (_p, args, ctx) => {
          const input = orderInput(args.input, false) as { sku: string; qty: number };
          return gqlOrder(ctx.orders.create(input).order);
        },
      },
      updateOrder: {
        type: 'Order',
        description: 'Changes a pending order.',
        args: { id: { type: 'ID!' }, input: { type: 'UpdateOrderInput!' } },
        resolve: (_p, args, ctx) => {
          const id = String(args.id);
          const raw = Object.fromEntries(
            Object.entries(args.input as Record<string, unknown>).filter(([, v]) => v !== null),
          );
          const change = orderInput(raw, true);
          return changeOrder(id, () => ctx.orders.update(id, change));
        },
      },
      payOrder: {
        type: 'Order',
        description: 'Pays a pending order.',
        args: { id: { type: 'ID!' } },
        resolve: (_p, args, ctx) =>
          changeOrder(String(args.id), () => ctx.orders.pay(String(args.id))),
      },
      cancelOrder: {
        type: 'Order',
        description: 'Cancels a pending order.',
        args: { id: { type: 'ID!' } },
        resolve: (_p, args, ctx) =>
          changeOrder(String(args.id), () => ctx.orders.cancel(String(args.id))),
      },
      deleteOrder: {
        type: 'Boolean!',
        description: 'Deletes an order; false when there was none.',
        args: { id: { type: 'ID!' } },
        resolve: (_p, args, ctx) => ctx.orders.delete(String(args.id)),
      },
    },
  },
  Order: {
    kind: 'object',
    name: 'Order',
    description: 'An order.',
    fields: {
      id: { type: 'ID!' },
      sku: { type: 'String!' },
      qty: { type: 'Int!' },
      state: { type: 'OrderState!' },
      createdAt: { type: 'String!', description: 'ISO 8601 creation time.' },
    },
  },
  OrderState: { kind: 'enum', name: 'OrderState', values: ['PENDING', 'PAID', 'CANCELLED'] },
  CreateOrderInput: {
    kind: 'input',
    name: 'CreateOrderInput',
    fields: { sku: { type: 'String!' }, qty: { type: 'Int!' } },
  },
  UpdateOrderInput: {
    kind: 'input',
    name: 'UpdateOrderInput',
    fields: { sku: { type: 'String' }, qty: { type: 'Int' } },
  },
  User: { kind: 'object', name: 'User', fields: { username: { type: 'String!' } } },
};

const typeRefCache = new Map<string, TypeRef>();

function typeRef(spec: string): TypeRef {
  let ref = typeRefCache.get(spec);
  if (ref === undefined) {
    const parser = new Parser(`query($v: ${spec}) { x }`);
    const op = parser.document().operations[0] as OperationNode;
    ref = (op.variables[0] as VariableDefinition).type;
    typeRefCache.set(spec, ref);
  }
  return ref;
}

function printType(ref: TypeRef): string {
  if (ref.kind === 'nonNull') return `${printType(ref.of)}!`;
  if (ref.kind === 'list') return `[${printType(ref.of)}]`;
  return ref.name;
}

function namedType(ref: TypeRef): string {
  return ref.kind === 'named' ? ref.name : namedType(ref.of);
}

function printDefault(value: unknown): string {
  return JSON.stringify(value);
}

function description(text: string | undefined, indent: string): string {
  return text === undefined ? '' : `${indent}"""${text}"""\n`;
}

/** The schema in SDL, served at `GET /graphql/schema.graphql`. */
export function printSchema(): string {
  const blocks: string[] = ['schema {\n  query: Query\n  mutation: Mutation\n}'];
  for (const type of Object.values(TYPES)) {
    if (type.kind === 'scalar') continue;
    let block = description(type.description, '');
    if (type.kind === 'enum') {
      block += `enum ${type.name} {\n${type.values.map((v) => `  ${v}`).join('\n')}\n}`;
    } else if (type.kind === 'input') {
      const fields = Object.entries(type.fields).map(([name, def]) => `  ${name}: ${def.type}`);
      block += `input ${type.name} {\n${fields.join('\n')}\n}`;
    } else {
      const fields = Object.entries(type.fields).map(([name, def]) => {
        const args = Object.entries(def.args ?? {}).map(
          ([arg, a]) =>
            `${arg}: ${a.type}${a.defaultValue === undefined ? '' : ` = ${printDefault(a.defaultValue)}`}`,
        );
        const argText = args.length === 0 ? '' : `(${args.join(', ')})`;
        return `${description(def.description, '  ')}  ${name}${argText}: ${def.type}`;
      });
      block += `type ${type.name} {\n${fields.join('\n')}\n}`;
    }
    blocks.push(block);
  }
  return `${blocks.join('\n\n')}\n`;
}

// ---------------------------------------------------------------------------------------------
// Validation and execution
// ---------------------------------------------------------------------------------------------

/** A GraphQL request. */
export interface GraphQLRequest {
  query: string;
  variables?: Record<string, unknown> | null;
  operationName?: string | null;
}

/** A GraphQL response body. */
export interface GraphQLResult {
  data?: Record<string, unknown> | null;
  errors?: GraphQLError[];
}

class RequestError extends Error {
  readonly errors: GraphQLError[];
  constructor(errors: GraphQLError[]) {
    super(errors[0]?.message ?? 'Invalid request.');
    this.errors = errors;
  }
}

function at(doc: DocumentNode, start: number): Location[] {
  return [locate(doc.source, start)];
}

function inputType(name: string): boolean {
  const type = TYPES[name];
  return type !== undefined && type.kind !== 'object';
}

/** Coerces a JSON variable value to `ref` (spec §3.11 input coercion). */
function coerceInput(value: unknown, ref: TypeRef, where: string): unknown {
  if (ref.kind === 'nonNull') {
    if (value === null || value === undefined) {
      throw new Error(`${where}: expected non-null ${printType(ref)}, got null.`);
    }
    return coerceInput(value, ref.of, where);
  }
  if (value === null || value === undefined) return null;
  if (ref.kind === 'list') {
    const items = Array.isArray(value) ? value : [value];
    return items.map((item, i) => coerceInput(item, ref.of, `${where}[${i}]`));
  }
  const type = TYPES[ref.name];
  const bad = (): never => {
    throw new Error(`${where}: ${ref.name} cannot represent ${JSON.stringify(value)}.`);
  };
  if (type === undefined) return bad();
  if (type.kind === 'scalar') {
    switch (type.name) {
      case 'Int':
        return typeof value === 'number' &&
          Number.isInteger(value) &&
          Math.abs(value) <= 2 ** 31 - 1
          ? value
          : bad();
      case 'Float':
        return typeof value === 'number' && Number.isFinite(value) ? value : bad();
      case 'Boolean':
        return typeof value === 'boolean' ? value : bad();
      case 'String':
        return typeof value === 'string' ? value : bad();
      default: // ID
        if (typeof value === 'string') return value;
        return typeof value === 'number' && Number.isInteger(value) ? String(value) : bad();
    }
  }
  if (type.kind === 'enum') {
    return typeof value === 'string' && type.values.includes(value) ? value : bad();
  }
  if (type.kind === 'input') {
    if (typeof value !== 'object' || Array.isArray(value)) return bad();
    const obj = value as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      if (type.fields[key] === undefined) {
        throw new Error(`${where}: field "${key}" is not defined by type "${type.name}".`);
      }
    }
    const out: Record<string, unknown> = {};
    for (const [name, def] of Object.entries(type.fields)) {
      const field = typeRef(def.type);
      if (!(name in obj)) {
        if (def.defaultValue !== undefined) out[name] = def.defaultValue;
        else if (field.kind === 'nonNull') {
          throw new Error(
            `${where}: field "${name}" of required type "${def.type}" was not provided.`,
          );
        }
        continue;
      }
      out[name] = coerceInput(obj[name], field, `${where}.${name}`);
    }
    return out;
  }
  return bad();
}

/** Reads a literal (with variables already coerced) as a JSON value for {@link coerceInput}. */
function literal(node: ValueNode, variables: Record<string, unknown>): unknown {
  switch (node.kind) {
    case 'variable':
      return variables[node.name];
    case 'int':
      return Number(node.value);
    case 'float':
      return Number(node.value);
    case 'string':
    case 'enum':
      return node.value;
    case 'boolean':
      return node.value === 'true';
    case 'null':
      return null;
    case 'list':
      return node.values.map((v) => literal(v, variables));
    case 'object':
      return Object.fromEntries(node.fields.map((f) => [f.name, literal(f.value, variables)]));
  }
}

/** Checks a literal's kind against the type (strings for enums and numbers for strings fail). */
function checkLiteral(node: ValueNode, ref: TypeRef, errors: string[], where: string): void {
  if (node.kind === 'variable') return;
  if (ref.kind === 'nonNull') {
    if (node.kind === 'null') errors.push(`${where}: expected ${printType(ref)}, found null.`);
    else checkLiteral(node, ref.of, errors, where);
    return;
  }
  if (node.kind === 'null') return;
  if (ref.kind === 'list') {
    for (const item of node.kind === 'list' ? node.values : [node])
      checkLiteral(item, ref.of, errors, where);
    return;
  }
  const type = TYPES[ref.name];
  const fail = (): void => {
    errors.push(`${where}: ${ref.name} cannot represent the value.`);
  };
  if (type?.kind === 'enum') {
    if (node.kind !== 'enum' || !type.values.includes(node.value)) fail();
  } else if (type?.kind === 'scalar') {
    const ok =
      (type.name === 'Int' && node.kind === 'int') ||
      (type.name === 'Float' && (node.kind === 'int' || node.kind === 'float')) ||
      (type.name === 'String' && node.kind === 'string') ||
      (type.name === 'Boolean' && node.kind === 'boolean') ||
      (type.name === 'ID' && (node.kind === 'string' || node.kind === 'int'));
    if (!ok) fail();
  } else if (type?.kind === 'input') {
    if (node.kind !== 'object') {
      fail();
      return;
    }
    for (const field of node.fields) {
      const def = type.fields[field.name];
      if (def === undefined)
        errors.push(`${where}: field "${field.name}" is not defined by type "${type.name}".`);
      else checkLiteral(field.value, typeRef(def.type), errors, `${where}.${field.name}`);
    }
    for (const [name, def] of Object.entries(type.fields)) {
      if (typeRef(def.type).kind === 'nonNull' && !node.fields.some((f) => f.name === name)) {
        errors.push(`${where}: field "${name}" of required type "${def.type}" was not provided.`);
      }
    }
  }
}

/** Validates the selections of an operation against the schema (a subset of spec §5). */
function validate(doc: DocumentNode, op: OperationNode): GraphQLError[] {
  const errors: GraphQLError[] = [];
  const defined = new Map(op.variables.map((v) => [v.name, v]));
  const seenVariables = new Set<string>();
  for (const v of op.variables) {
    if (seenVariables.has(v.name)) {
      errors.push({
        message: `There can be only one variable named "$${v.name}".`,
        locations: at(doc, v.start),
      });
    }
    seenVariables.add(v.name);
    if (!inputType(namedType(v.type))) {
      errors.push({
        message: `Variable "$${v.name}" cannot be non-input type "${printType(v.type)}".`,
        locations: at(doc, v.start),
      });
    }
  }
  const visiting = new Set<string>();

  const checkArgs = (
    args: Argument[],
    defs: Record<string, ArgumentDef>,
    owner: string,
    start: number,
  ): void => {
    for (const arg of args) {
      const def = defs[arg.name];
      if (def === undefined) {
        errors.push({
          message: `Unknown argument "${arg.name}" on ${owner}.`,
          locations: at(doc, arg.start),
        });
        continue;
      }
      const problems: string[] = [];
      checkLiteral(arg.value, typeRef(def.type), problems, `Argument "${arg.name}"`);
      for (const message of problems) errors.push({ message, locations: at(doc, arg.start) });
      const usesVariable = (node: ValueNode): void => {
        if (node.kind === 'variable') {
          if (!defined.has(node.name)) {
            errors.push({
              message: `Variable "$${node.name}" is not defined.`,
              locations: at(doc, node.start),
            });
          }
        } else if (node.kind === 'list') node.values.forEach(usesVariable);
        else if (node.kind === 'object') node.fields.forEach((f) => usesVariable(f.value));
      };
      usesVariable(arg.value);
    }
    for (const [name, def] of Object.entries(defs)) {
      const ref = typeRef(def.type);
      if (
        ref.kind === 'nonNull' &&
        def.defaultValue === undefined &&
        !args.some((a) => a.name === name)
      ) {
        errors.push({
          message: `${owner} argument "${name}" of type "${def.type}" is required, but it was not provided.`,
          locations: at(doc, start),
        });
      }
    }
  };

  const checkDirectives = (directives: Directive[]): void => {
    for (const d of directives) {
      if (d.name !== 'include' && d.name !== 'skip') {
        errors.push({ message: `Unknown directive "@${d.name}".`, locations: at(doc, d.start) });
        continue;
      }
      checkArgs(d.args, { if: { type: 'Boolean!' } }, `Directive "@${d.name}"`, d.start);
    }
  };

  const checkSelections = (selections: Selection[], typeName: string): void => {
    const type = TYPES[typeName];
    if (type?.kind !== 'object') return;
    for (const sel of selections) {
      checkDirectives(sel.directives);
      if (sel.kind === 'field') {
        if (sel.name === '__typename') {
          if (sel.selections !== undefined) {
            errors.push({
              message: 'Field "__typename" must not have a selection.',
              locations: at(doc, sel.start),
            });
          }
          continue;
        }
        if (sel.name === '__schema' || sel.name === '__type') {
          errors.push({
            message:
              'Introspection is not supported by the reference server; its SDL is at GET /graphql/schema.graphql.',
            locations: at(doc, sel.start),
          });
          continue;
        }
        const field = type.fields[sel.name];
        if (field === undefined) {
          errors.push({
            message: `Cannot query field "${sel.name}" on type "${typeName}".`,
            locations: at(doc, sel.start),
          });
          continue;
        }
        checkArgs(sel.args, field.args ?? {}, `Field "${typeName}.${sel.name}"`, sel.start);
        const target = namedType(typeRef(field.type));
        const isObject = TYPES[target]?.kind === 'object';
        if (isObject && sel.selections === undefined) {
          errors.push({
            message: `Field "${sel.name}" of type "${field.type}" must have a selection of subfields.`,
            locations: at(doc, sel.start),
          });
        } else if (!isObject && sel.selections !== undefined) {
          errors.push({
            message: `Field "${sel.name}" must not have a selection since type "${field.type}" has no subfields.`,
            locations: at(doc, sel.start),
          });
        } else if (sel.selections !== undefined) {
          checkSelections(sel.selections, target);
        }
        continue;
      }
      const condition =
        sel.kind === 'inline' ? sel.typeCondition : doc.fragments.get(sel.name)?.typeCondition;
      if (sel.kind === 'spread' && !doc.fragments.has(sel.name)) {
        errors.push({ message: `Unknown fragment "${sel.name}".`, locations: at(doc, sel.start) });
        continue;
      }
      if (condition !== undefined && condition !== typeName) {
        errors.push({
          message:
            TYPES[condition] === undefined
              ? `Unknown type "${condition}".`
              : `Fragment cannot be spread here as objects of type "${typeName}" can never be of type "${condition}".`,
          locations: at(doc, sel.start),
        });
        continue;
      }
      if (sel.kind === 'inline') {
        checkSelections(sel.selections, typeName);
      } else {
        if (visiting.has(sel.name)) {
          errors.push({
            message: `Cannot spread fragment "${sel.name}" within itself.`,
            locations: at(doc, sel.start),
          });
          continue;
        }
        visiting.add(sel.name);
        checkSelections((doc.fragments.get(sel.name) as FragmentNode).selections, typeName);
        visiting.delete(sel.name);
      }
    }
  };

  const root = op.operation === 'mutation' ? 'Mutation' : 'Query';
  checkSelections(op.selections, root);
  return errors;
}

class NullPropagation extends Error {}

/** Runs one request against the schema. Never throws. */
export function execute(request: GraphQLRequest, context: GraphQLContext): GraphQLResult {
  let doc: DocumentNode;
  try {
    doc = parse(request.query);
  } catch (err) {
    if (err instanceof GraphQLSyntaxError) {
      return {
        errors: [
          {
            message: err.message,
            locations: [err.location],
            extensions: { code: 'GRAPHQL_PARSE_FAILED' },
          },
        ],
      };
    }
    throw err;
  }
  try {
    return run(doc, request, context);
  } catch (err) {
    if (err instanceof RequestError) return { errors: err.errors };
    throw err;
  }
}

/** Picks the operation to run (spec §6.1 GetOperation). */
export function selectOperation(
  doc: DocumentNode,
  operationName: string | null | undefined,
): OperationNode {
  if (operationName === undefined || operationName === null) {
    if (doc.operations.length !== 1) {
      throw new RequestError([
        {
          message:
            doc.operations.length === 0
              ? 'The document has no operation.'
              : 'Must provide operation name if query contains multiple operations.',
          extensions: { code: 'BAD_REQUEST' },
        },
      ]);
    }
    return doc.operations[0] as OperationNode;
  }
  const op = doc.operations.find((o) => o.name === operationName);
  if (op === undefined) {
    throw new RequestError([
      {
        message: `Unknown operation named "${operationName}".`,
        extensions: { code: 'BAD_REQUEST' },
      },
    ]);
  }
  return op;
}

function run(doc: DocumentNode, request: GraphQLRequest, context: GraphQLContext): GraphQLResult {
  const op = selectOperation(doc, request.operationName);
  if (op.operation === 'subscription') {
    throw new RequestError([
      {
        message: 'Subscriptions are not supported.',
        locations: at(doc, op.start),
        extensions: { code: 'BAD_REQUEST' },
      },
    ]);
  }
  const validationErrors = validate(doc, op);
  if (validationErrors.length > 0) {
    throw new RequestError(
      validationErrors.map((e) => ({ ...e, extensions: { code: 'GRAPHQL_VALIDATION_FAILED' } })),
    );
  }

  // Variables (spec §6.1.2 CoerceVariableValues).
  const given = request.variables ?? {};
  const variables: Record<string, unknown> = {};
  const variableErrors: GraphQLError[] = [];
  for (const def of op.variables) {
    try {
      if (!(def.name in given)) {
        if (def.defaultValue !== undefined) {
          variables[def.name] = coerceInput(
            literal(def.defaultValue, {}),
            def.type,
            `Variable "$${def.name}"`,
          );
        } else if (def.type.kind === 'nonNull') {
          throw new Error(
            `Variable "$${def.name}" of required type "${printType(def.type)}" was not provided.`,
          );
        }
        continue;
      }
      variables[def.name] = coerceInput(given[def.name], def.type, `Variable "$${def.name}"`);
    } catch (err) {
      variableErrors.push({
        message: (err as Error).message,
        locations: at(doc, def.start),
        extensions: { code: 'BAD_USER_INPUT' },
      });
    }
  }
  if (variableErrors.length > 0) throw new RequestError(variableErrors);

  const errors: GraphQLError[] = [];

  const included = (directives: Directive[]): boolean => {
    for (const d of directives) {
      const arg = d.args.find((a) => a.name === 'if');
      const value = arg === undefined ? undefined : literal(arg.value, variables);
      if (d.name === 'skip' && value === true) return false;
      if (d.name === 'include' && value === false) return false;
    }
    return true;
  };

  /** CollectFields (spec §6.3.2): response key → field nodes, in order. */
  const collect = (
    selections: Selection[],
    out: Map<string, FieldNode[]>,
  ): Map<string, FieldNode[]> => {
    for (const sel of selections) {
      if (!included(sel.directives)) continue;
      if (sel.kind === 'field') {
        const key = sel.alias ?? sel.name;
        const list = out.get(key);
        if (list === undefined) out.set(key, [sel]);
        else list.push(sel);
      } else if (sel.kind === 'inline') {
        collect(sel.selections, out);
      } else {
        collect((doc.fragments.get(sel.name) as FragmentNode).selections, out);
      }
    }
    return out;
  };

  const completeValue = (
    ref: TypeRef,
    nodes: FieldNode[],
    value: unknown,
    path: (string | number)[],
  ): unknown => {
    if (ref.kind === 'nonNull') {
      const completed = completeValue(ref.of, nodes, value, path);
      if (completed === null) {
        errors.push({
          message: `Cannot return null for non-nullable field.`,
          locations: at(doc, (nodes[0] as FieldNode).start),
          path: [...path],
          extensions: { code: 'INTERNAL_SERVER_ERROR' },
        });
        throw new NullPropagation();
      }
      return completed;
    }
    if (value === null || value === undefined) return null;
    if (ref.kind === 'list') {
      const items = value as unknown[];
      return items.map((item, i) => {
        try {
          return completeValue(ref.of, nodes, item, [...path, i]);
        } catch (err) {
          if (err instanceof NullPropagation) {
            if (ref.of.kind === 'nonNull') throw err;
            return null;
          }
          throw err;
        }
      });
    }
    const type = TYPES[ref.name] as TypeDef;
    if (type.kind === 'object') {
      const sub = new Map<string, FieldNode[]>();
      for (const node of nodes) if (node.selections !== undefined) collect(node.selections, sub);
      return executeFields(type, value as Record<string, unknown>, sub, path);
    }
    if (type.kind === 'scalar' && type.name === 'ID') return String(value);
    return value;
  };

  const executeFields = (
    type: Extract<TypeDef, { kind: 'object' }>,
    parent: Record<string, unknown>,
    fields: Map<string, FieldNode[]>,
    path: (string | number)[],
  ): Record<string, unknown> | null => {
    const out: Record<string, unknown> = {};
    for (const [key, nodes] of fields) {
      const node = nodes[0] as FieldNode;
      if (node.name === '__typename') {
        out[key] = type.name;
        continue;
      }
      const def = type.fields[node.name] as FieldDef;
      const fieldPath = [...path, key];
      const ref = typeRef(def.type);
      let value: unknown;
      try {
        const args: Record<string, unknown> = {};
        for (const [name, argDef] of Object.entries(def.args ?? {})) {
          const argNode = node.args.find((a) => a.name === name);
          const argRef = typeRef(argDef.type);
          if (
            argNode === undefined ||
            (argNode.value.kind === 'variable' && !(argNode.value.name in variables))
          ) {
            if (argDef.defaultValue !== undefined) args[name] = argDef.defaultValue;
            else if (argRef.kind === 'nonNull') {
              throw new FieldError(
                'BAD_USER_INPUT',
                `Argument "${name}" of required type "${argDef.type}" was not provided.`,
              );
            } else args[name] = null;
            continue;
          }
          try {
            args[name] = coerceInput(
              literal(argNode.value, variables),
              argRef,
              `Argument "${name}"`,
            );
          } catch (err) {
            throw new FieldError('BAD_USER_INPUT', (err as Error).message);
          }
        }
        value = def.resolve === undefined ? parent[node.name] : def.resolve(parent, args, context);
      } catch (err) {
        if (err instanceof NullPropagation) throw err;
        const fieldError =
          err instanceof FieldError
            ? err
            : new FieldError('INTERNAL_SERVER_ERROR', 'Internal error.');
        errors.push({
          message: fieldError.message,
          locations: at(doc, node.start),
          path: fieldPath,
          extensions: { code: fieldError.code },
        });
        if (ref.kind === 'nonNull') throw new NullPropagation();
        out[key] = null;
        continue;
      }
      try {
        out[key] = completeValue(ref, nodes, value, fieldPath);
      } catch (err) {
        if (err instanceof NullPropagation && ref.kind !== 'nonNull') {
          out[key] = null;
          continue;
        }
        throw err;
      }
    }
    return out;
  };

  const rootType = TYPES[op.operation === 'mutation' ? 'Mutation' : 'Query'] as Extract<
    TypeDef,
    { kind: 'object' }
  >;
  let data: Record<string, unknown> | null;
  try {
    data = executeFields(rootType, {}, collect(op.selections, new Map()), []);
  } catch (err) {
    if (!(err instanceof NullPropagation)) throw err;
    data = null;
  }
  return errors.length === 0 ? { data } : { data, errors };
}

/** The operation type of a request's chosen operation, or `undefined` if it cannot be told. */
export function operationType(request: GraphQLRequest): OperationNode['operation'] | undefined {
  try {
    return selectOperation(parse(request.query), request.operationName).operation;
  } catch {
    return undefined;
  }
}
