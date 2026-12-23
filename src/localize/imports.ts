import type { ImportForm } from "./types.ts";

export type ImportRef = { specifier: string; form: ImportForm; line: number };

const MAX_TOKENS = 200_000;
const MAX_SPECIFIER = 200;
const SCAN_AHEAD = 400;

type Token = { kind: "word" | "punct" | "string" | "other"; value: string; line: number };

const REGEX_AFTER_WORD = new Set(["return", "typeof", "case", "delete", "void", "throw", "in", "of", "new", "else", "do", "yield", "await"]);
const REGEX_AFTER_PUNCT = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^"]);

function newlines(source: string, from: number, to: number): number {
  let count = 0;
  for (let i = from; i < to; i += 1) if (source.charCodeAt(i) === 10) count += 1;
  return count;
}

/** The index just after the closing quote of a string that starts at `start`, or after the line if it never closes. */
function skipString(source: string, start: number): number {
  const quote = source[start];
  for (let i = start + 1; i < source.length; i += 1) {
    const c = source[i];
    if (c === "\\") i += 1;
    else if (c === quote) return i + 1;
    else if (c === "\n") return i;
  }
  return source.length;
}

/** The index just after the closing backtick of a template literal, including nested `${ ... }` code. */
function skipTemplate(source: string, start: number): number {
  let i = start + 1;
  while (i < source.length) {
    const c = source[i];
    if (c === "\\") i += 2;
    else if (c === "`") return i + 1;
    else if (c === "$" && source[i + 1] === "{") i = skipBraces(source, i + 2);
    else i += 1;
  }
  return source.length;
}

/** The index just after the `}` that closes code starting at `start` (inside a `${`). */
function skipBraces(source: string, start: number): number {
  let depth = 1;
  let i = start;
  while (i < source.length) {
    const c = source[i];
    if (c === '"' || c === "'") i = skipString(source, i);
    else if (c === "`") i = skipTemplate(source, i);
    else {
      if (c === "{") depth += 1;
      else if (c === "}" && (depth -= 1) === 0) return i + 1;
      i += 1;
    }
  }
  return source.length;
}

function skipRegex(source: string, start: number): number | undefined {
  let inClass = false;
  for (let i = start + 1; i < source.length; i += 1) {
    const c = source[i];
    if (c === "\n") return undefined;
    if (c === "\\") i += 1;
    else if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) return i + 1;
  }
  return undefined;
}

/** Splits source into words, punctuation and string literals. Comments, template literals and regex literals are skipped, so text inside them is never read as code. */
function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let line = 1;
  let i = 0;
  while (i < source.length && tokens.length < MAX_TOKENS) {
    const c = source[i] as string;
    if (c === "\n") {
      line += 1;
      i += 1;
    } else if (/\s/.test(c)) {
      i += 1;
    } else if (c === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
    } else if (c === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end === -1 ? source.length : end + 2;
      line += newlines(source, i, stop);
      i = stop;
    } else if (c === '"' || c === "'") {
      const stop = skipString(source, i);
      const closed = source[stop - 1] === c && stop - i >= 2;
      tokens.push({ kind: "string", value: closed ? source.slice(i + 1, stop - 1) : "", line });
      i = stop;
    } else if (c === "`") {
      const stop = skipTemplate(source, i);
      tokens.push({ kind: "other", value: "`", line });
      line += newlines(source, i, stop);
      i = stop;
    } else if (/[A-Za-z_$]/.test(c)) {
      let stop = i + 1;
      while (stop < source.length && /[A-Za-z0-9_$]/.test(source[stop] as string)) stop += 1;
      tokens.push({ kind: "word", value: source.slice(i, stop), line });
      i = stop;
    } else if (/[0-9]/.test(c)) {
      let stop = i + 1;
      while (stop < source.length && /[0-9A-Za-z_.]/.test(source[stop] as string)) stop += 1;
      tokens.push({ kind: "other", value: "0", line });
      i = stop;
    } else {
      const previous = tokens.at(-1);
      const regexAllowed =
        previous === undefined ||
        (previous.kind === "punct" && REGEX_AFTER_PUNCT.has(previous.value)) ||
        (previous.kind === "word" && REGEX_AFTER_WORD.has(previous.value));
      const stop = c === "/" && regexAllowed ? skipRegex(source, i) : undefined;
      if (stop !== undefined) {
        tokens.push({ kind: "other", value: "/", line });
        i = stop;
      } else {
        tokens.push({ kind: "punct", value: c, line });
        i += 1;
      }
    }
  }
  return tokens;
}

const isPunct = (token: Token | undefined, value: string): boolean => token?.kind === "punct" && token.value === value;
const isWord = (token: Token | undefined, value: string): boolean => token?.kind === "word" && token.value === value;

/** Whether `import { type A, type B } from` brings in only types (such an import is erased and creates no runtime dependency). */
function onlyTypeSpecifiers(clause: Token[]): boolean {
  if (!isPunct(clause[0], "{")) return false;
  const items: Token[][] = [[]];
  for (const token of clause.slice(1)) {
    if (isPunct(token, "}")) break;
    if (isPunct(token, ",")) items.push([]);
    else (items.at(-1) as Token[]).push(token);
  }
  const named = items.filter((item) => item.length > 0);
  return named.length > 0 && named.every((item) => isWord(item[0], "type") && item.length > 1 && !isWord(item[1], "as"));
}

/**
 * The module specifiers a JavaScript or TypeScript file imports at run time, in source order: `import … from`, `import "x"`,
 * `import("x")`, `export … from`, and `require("x")`. Type-only imports and exports are left out (they are erased, so they
 * cannot make a test depend on a module), as are specifiers that are not plain string literals. This is a lexical scan, not a
 * full parse: it is deterministic and bounded, and it never executes or evaluates anything.
 */
export function scanImports(source: string): ImportRef[] {
  const tokens = tokenize(source);
  const found: ImportRef[] = [];
  const add = (token: Token | undefined, form: ImportForm, line: number): void => {
    if (token?.kind === "string" && token.value !== "" && token.value.length <= MAX_SPECIFIER && !/[\u0000-\u001f]/.test(token.value)) {
      found.push({ specifier: token.value, form, line });
    }
  };

  for (let k = 0; k < tokens.length; k += 1) {
    const token = tokens[k] as Token;
    if (token.kind !== "word" || isPunct(tokens[k - 1], ".")) continue;
    const next = tokens[k + 1];

    if (token.value === "require") {
      if (isPunct(next, "(") && tokens[k + 2]?.kind === "string" && isPunct(tokens[k + 3], ")")) add(tokens[k + 2], "require", token.line);
    } else if (token.value === "import") {
      if (next?.kind === "string") add(next, "import", token.line);
      else if (isPunct(next, "(")) {
        if (tokens[k + 2]?.kind === "string" && (isPunct(tokens[k + 3], ")") || isPunct(tokens[k + 3], ","))) add(tokens[k + 2], "dynamic_import", token.line);
      } else if (!isPunct(next, ".")) {
        const typeKeyword = isWord(next, "type") && !(isWord(tokens[k + 2], "from") && tokens[k + 3]?.kind === "string");
        const clause: Token[] = [];
        let depth = 0;
        for (let j = k + 1; j < Math.min(tokens.length, k + SCAN_AHEAD); j += 1) {
          const candidate = tokens[j] as Token;
          if (isPunct(candidate, "{")) depth += 1;
          else if (isPunct(candidate, "}")) depth -= 1;
          else if (depth === 0 && (isPunct(candidate, "=") || isPunct(candidate, ";") || isWord(candidate, "import"))) break;
          if (depth === 0 && isWord(candidate, "from") && tokens[j + 1]?.kind === "string") {
            if (!typeKeyword && !onlyTypeSpecifiers(clause)) add(tokens[j + 1], "import", token.line);
            break;
          }
          clause.push(candidate);
        }
      }
    } else if (token.value === "export") {
      const typeOnly = isWord(next, "type") && (isPunct(tokens[k + 2], "{") || isPunct(tokens[k + 2], "*"));
      const start = typeOnly ? k + 2 : k + 1;
      const head = tokens[start];
      if (typeOnly || !(isPunct(head, "{") || isPunct(head, "*"))) continue;
      let depth = 0;
      const limit = isPunct(head, "*") ? start + 6 : Math.min(tokens.length, start + SCAN_AHEAD);
      for (let j = start; j < limit && j < tokens.length; j += 1) {
        const candidate = tokens[j] as Token;
        if (isPunct(candidate, "{")) depth += 1;
        else if (isPunct(candidate, "}")) {
          depth -= 1;
          // `export { a }` without `from` is a local export: it must not run on into the next statement.
          if (depth === 0 && !(isWord(tokens[j + 1], "from") && tokens[j + 2]?.kind === "string")) break;
        } else if (depth === 0 && (isPunct(candidate, ";") || isPunct(candidate, "="))) break;
        if (depth === 0 && isWord(candidate, "from") && tokens[j + 1]?.kind === "string") {
          add(tokens[j + 1], "export_from", token.line);
          break;
        }
      }
    }
  }
  return found;
}
