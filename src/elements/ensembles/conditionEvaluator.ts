import { types } from 'node:util';
import { ENSEMBLE_HARD_LIMITS } from './constants.js';

const MAX_TOKENS = 256;
const MAX_DEPTH = 32;
const MAX_NODES = 128;

type Scalar = boolean | number | string | null | undefined;
const literals = new Map<string, Scalar>([
  ['true', true], ['false', false], ['null', null], ['undefined', undefined]
]);

// Reserved in every position, even in branches that would short-circuit.
const forbidden = new Set([
  '__proto__', 'constructor', 'prototype', '__defineGetter__', '__defineSetter__',
  '__lookupGetter__', '__lookupSetter__', 'toString', 'valueOf', 'hasOwnProperty',
  'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString',
  'this', 'new', 'in', 'instanceof', 'typeof', 'delete', 'void', 'await',
  'import', 'export', 'function', 'class', 'return', 'yield', 'super',
  'eval', 'Function', 'require', 'process', 'global', 'globalThis', 'window',
  'document', 'Reflect', 'Proxy', 'fetch', 'NaN', 'Infinity'
]);

const precedence = {
  '||': 1, '&&': 2,
  '==': 3, '!=': 3, '===': 3, '!==': 3,
  '<': 4, '>': 4, '<=': 4, '>=': 4,
  '-': 5, '*': 6, '/': 6
} as const;
type Binary = keyof typeof precedence;
type Unary = '!' | '-' | '+';
type Token =
  | { kind: 'literal'; value: Scalar }
  | { kind: 'name'; value: string }
  | { kind: Binary | Unary | '.' | '(' | ')' | 'end' };

const symbols = [
  '===', '!==', '==', '!=', '<=', '>=', '&&', '||',
  '<', '>', '!', '-', '+', '*', '/', '.', '(', ')'
] as const;

const escapes = new Map([
  ["'", "'"], ['"', '"'], ['\\', '\\'], ['n', '\n'], ['r', '\r'], ['t', '\t']
]);

function finite(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError('Expected a finite number');
  }
  return value;
}

class Lexer {
  private position = 0;

  constructor(private readonly source: string) {}

  tokenize(): Token[] {
    const tokens: Token[] = [];
    while (this.position < this.source.length) {
      const char = this.source[this.position];
      if (/\s/.test(char)) {
        this.position++;
        continue;
      }
      if (tokens.length >= MAX_TOKENS) {
        throw new RangeError('Too many condition tokens');
      }
      tokens.push(this.next(char));
    }
    tokens.push({ kind: 'end' });
    return tokens;
  }

  private next(char: string): Token {
    if (char === '"' || char === "'") {
      return { kind: 'literal', value: this.quoted(char) };
    }
    if (/[a-zA-Z_]/.test(char)) {
      return this.word();
    }
    if (/\d/.test(char)) {
      const decimal = /(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
      decimal.lastIndex = this.position;
      const match = decimal.exec(this.source);
      if (!match) {
        throw new SyntaxError('Invalid number');
      }
      this.position = decimal.lastIndex;
      return { kind: 'literal', value: finite(Number(match[0])) };
    }
    const symbol = symbols.find(op => this.source.startsWith(op, this.position));
    if (!symbol || ((symbol === '-' || symbol === '+') && this.source[this.position + 1] === symbol)) {
      throw new SyntaxError('Invalid condition token');
    }
    this.position += symbol.length;
    return { kind: symbol };
  }

  private word(): Token {
    const start = this.position++;
    // Hyphenated member names are common. A spaced minus denotes subtraction.
    while (this.position < this.source.length) {
      const char = this.source[this.position];
      if (/\w/.test(char) || (char === '-' && /[a-zA-Z_]/.test(this.source[this.position + 1] ?? ''))) {
        this.position++;
      } else {
        break;
      }
    }
    const name = this.source.slice(start, this.position);
    if (forbidden.has(name)) {
      throw new SyntaxError('Reserved condition name');
    }
    return literals.has(name) ? { kind: 'literal', value: literals.get(name) } : { kind: 'name', value: name };
  }

  private quoted(quote: string): string {
    this.position++;
    let result = '';
    while (this.position < this.source.length) {
      const char = this.source[this.position++];
      if (char === quote) {
        return result;
      }
      if (char < ' ') {
        throw new SyntaxError('Unexpected control character');
      }
      if (char === '\\') {
        const escaped = escapes.get(this.source[this.position++]);
        if (escaped === undefined) {
          throw new SyntaxError('Invalid string escape');
        }
        result += escaped;
      } else {
        result += char;
      }
    }
    throw new SyntaxError('Unterminated string');
  }
}

type Expression = { height: number } & (
  | { kind: 'literal'; value: Scalar }
  | { kind: 'path'; keys: string[] }
  | { kind: 'unary'; op: Unary; operand: Expression }
  | { kind: 'binary'; op: Binary; left: Expression; right: Expression }
);

function isBinary(kind: Token['kind']): kind is Binary {
  return Object.hasOwn(precedence, kind);
}

class Parser {
  private cursor = 0;
  private nodes = 0;

  constructor(private readonly tokens: Token[]) {}

  parse(): Expression {
    const result = this.expression(1, 0);
    if (this.tokens[this.cursor].kind !== 'end') {
      throw new SyntaxError('Unexpected trailing token');
    }
    return result;
  }

  // Bound both recursive descent and the resulting tree, including left-associative chains.
  private node(expr: Expression): Expression {
    if (++this.nodes > MAX_NODES || expr.height > MAX_DEPTH) {
      throw new RangeError('Condition too complex');
    }
    return expr;
  }

  private expression(minPrecedence: number, depth: number): Expression {
    let left = this.primary(depth);
    let op = this.tokens[this.cursor].kind;
    while (isBinary(op) && precedence[op] >= minPrecedence) {
      this.cursor++;
      const right = this.expression(precedence[op] + 1, depth + 1);
      left = this.node({ kind: 'binary', op, left, right, height: 1 + Math.max(left.height, right.height) });
      op = this.tokens[this.cursor].kind;
    }
    return left;
  }

  private primary(depth: number): Expression {
    if (depth > MAX_DEPTH) {
      throw new RangeError('Condition nested too deeply');
    }
    const token = this.tokens[this.cursor++];
    switch (token.kind) {
      case 'literal':
        return this.node({ ...token, height: 0 });
      case 'name':
        return this.path(token.value);
      case '(': {
        const group = this.expression(1, depth + 1);
        if (this.tokens[this.cursor++].kind !== ')') {
          throw new SyntaxError('Expected closing parenthesis');
        }
        return group;
      }
      case '!': case '+': case '-': {
        const operand = this.primary(depth + 1);
        return this.node({ kind: 'unary', op: token.kind, operand, height: operand.height + 1 });
      }
      default:
        throw new SyntaxError('Expected condition operand');
    }
  }

  private path(first: string): Expression {
    const keys = [first];
    while (this.tokens[this.cursor].kind === '.') {
      this.cursor++;
      const key = this.tokens[this.cursor++];
      if (key.kind !== 'name') {
        throw new SyntaxError('Expected property name');
      }
      keys.push(key.value);
    }
    return this.node({ kind: 'path', keys, height: keys.length - 1 });
  }
}

function parseCondition(source: string, maxLength: number): Expression {
  if (typeof source !== 'string' || !Number.isFinite(maxLength) ||
      source.length > Math.min(maxLength, ENSEMBLE_HARD_LIMITS.MAX_CONDITION_LENGTH)) {
    throw new RangeError('Invalid condition length');
  }
  return new Parser(new Lexer(source).tokenize()).parse();
}

export function isValidCondition(source: string, maxLength: number): boolean {
  try {
    parseCondition(source, maxLength);
    return true;
  } catch {
    return false;
  }
}

// Keep absent values distinct until comparison, so two misspelled paths cannot authorize activation.
const missing = Symbol('missing');
type Value = Scalar | typeof missing;

function ownData(target: unknown, key: string): unknown {
  if (target === null || target === undefined || target === missing) {
    return missing;
  }
  if (types.isProxy(target) || typeof target === 'function') {
    throw new TypeError('Unsafe condition object');
  }
  if ((typeof target === 'string' || Array.isArray(target)) && key !== 'length') {
    throw new TypeError('Only length is available on strings and arrays');
  }
  if (!Object.hasOwn(target, key)) {
    return missing;
  }
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (!descriptor || !Object.hasOwn(descriptor, 'value')) {
    throw new TypeError('Cannot read an accessor');
  }
  return descriptor.value;
}

function readPath(scope: object, keys: string[]): Value {
  let value: unknown = scope;
  for (const key of keys) {
    value = ownData(value, key);
  }
  if (value === missing || value === null || value === undefined ||
      typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  // Never coerce a context object: even implicit conversion can call user code.
  return finite(value);
}

/** Abstract equality for the evaluator's scalar values only. */
export function loosePrimitiveEquals(left: Scalar, right: Scalar): boolean {
  if (typeof left === typeof right) {
    return left === right;
  }
  if (left === null || left === undefined) {
    return right === null || right === undefined;
  }
  if (right === null || right === undefined) {
    return false;
  }
  // Mixed boolean, string and number pairs compare numerically.
  return Number(left) === Number(right);
}

function compare(op: Binary, left: Value, right: Value): boolean | number {
  if (left === missing && right === missing) {
    throw new TypeError('Both operands are absent');
  }
  const a = left === missing ? undefined : left;
  const b = right === missing ? undefined : right;
  switch (op) {
    case '===': return a === b;
    case '!==': return a !== b;
    case '==': return loosePrimitiveEquals(a, b);
    case '!=': return !loosePrimitiveEquals(a, b);
    case '-': return finite(finite(a) - finite(b));
    case '*': return finite(finite(a) * finite(b));
    case '/': return finite(finite(a) / finite(b));
    default: return ordered(op, a, b);
  }
}

function ordered(op: Binary, a: Scalar, b: Scalar): boolean {
  if (a === null || a === undefined || b === null || b === undefined) {
    return false;
  }
  switch (op) {
    case '<': return a < b;
    case '>': return a > b;
    case '<=': return a <= b;
    case '>=': return a >= b;
    default: throw new SyntaxError('Invalid comparison');
  }
}

// Each node is visited at most once. Each path segment costs one name token.
// MAX_NODES + MAX_TOKENS therefore bounds total visits and lookups to 384.
function evaluate(expr: Expression, scope: object): Value {
  switch (expr.kind) {
    case 'literal': return expr.value;
    case 'path': return readPath(scope, expr.keys);
    case 'unary': {
      const value = evaluate(expr.operand, scope);
      if (expr.op === '!') {
        return value === missing || !value;
      }
      return expr.op === '-' ? -finite(value) : finite(value);
    }
    case 'binary': {
      const left = evaluate(expr.left, scope);
      if (expr.op === '&&') {
        return left === missing || !left ? left : evaluate(expr.right, scope);
      }
      if (expr.op === '||') {
        return left === missing || !left ? evaluate(expr.right, scope) : left;
      }
      return compare(expr.op, left, evaluate(expr.right, scope));
    }
  }
}

export function evaluateCondition(source: string, scope: object, maxLength: number): boolean {
  const result = evaluate(parseCondition(source, maxLength), scope);
  if (typeof result !== 'boolean') {
    throw new TypeError('Condition must return a boolean');
  }
  return result;
}
