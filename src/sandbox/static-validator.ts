/**
 * 行动脚本静态安全校验器与轻量 JS 词法掩码器。
 *
 * 职责：
 *   1. 在起 Worker 之前快速拒绝超长、含 NUL 字节、非合法 UTF-8 或含越权语法/标识符的脚本；
 *   2. 剥离注释、屏蔽普通字符串与正则字面量内部（保留模板字符串 `${...}` 内的可执行表达式），
 *      既避免注释与普通日志文本误报，又防止模板插值绕过；
 *   3. 额外对去注释源码检查字符串下标形式的高危逃逸模式（如 `['constructor']['constructor']`、`['__proto__']`）。
 */

import type { StaticValidationResult, ValidationDiagnostic } from './types.js';

export interface StaticValidatorOptions {
  readonly maxBytes?: number;
}

export interface ScannedJsSource {
  /** 注释与字面量内容被替换为空格（换行保留），模板 `${...}` 内部保留源码。 */
  readonly masked: string;
  /** 仅注释被替换为空格（换行保留），保留字符串与模板文本以便检测高危字符串键访问。 */
  readonly commentStripped: string;
  /** 每个字符位置对应的括号嵌套深度（`{}` / `()` / `[]`）。 */
  readonly depths: Int32Array;
  /** 每个字符位置是否为可执行代码（1）或注释/字面量内部（0）。 */
  readonly codeFlags: Uint8Array;
}

const REGEX_PREFIX_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'in',
  'instanceof',
  'of',
  'typeof',
  'void',
  'delete',
  'new',
  'await',
  'yield',
  'else',
  'do',
]);

/** 后随 `{` 表示对象字面量（表达式）而非语句块的关键字集合。 */
const EXPR_BRACE_KEYWORDS = new Set([
  'return',
  'case',
  'default',
  'throw',
  'in',
  'instanceof',
  'of',
  'typeof',
  'void',
  'delete',
  'new',
  'await',
  'yield',
  'extends',
]);

/** 后随 `(...)` 引导语句块的控制流关键字。 */
const CONTROL_PAREN_KEYWORDS = new Set([
  'if',
  'for',
  'while',
  'switch',
  'with',
  'catch',
]);

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function isIdentStart(code: number): boolean {
  return (
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code === 36 || // $
    code >= 0x80
  );
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function isWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11;
}

/**
 * 扫描 JS 源码，产出等长的 `masked` / `commentStripped` 字符串与位置深度表。
 * 所有换行符在输出中严格保留在原偏移，保证行列号计算零偏移。
 */
export function scanJsSource(source: string): ScannedJsSource {
  const len = source.length;
  const maskedChars = new Array<string>(len);
  const strippedChars = new Array<string>(len);
  const depths = new Int32Array(len);
  const codeFlags = new Uint8Array(len);

  let depth = 0;
  let prevTokenKind: 'none' | 'operator' | 'value' | 'keyword' | 'stmt-end' | 'arrow' = 'none';
  let prevIdent = '';
  let prevWasDot = false;
  const templateBraceStack: number[] = [];
  const braceKinds: ('block' | 'expr')[] = [];
  const parenKinds: ('control' | 'expr' | 'func-expr-params')[] = [];
  /** 追踪表达式位置的 `function` / `class` 所在嵌套深度（如 `const c = class extends ({ a: Object }.a) {} / 1`），使其闭合 `}` 产出 `'value'`。 */
  let pendingAsyncExpr = false;
  const funcExprDepths: number[] = [];
  const classExprDepths: number[] = [];
  let nextBraceIsExpr = false;

  const isExprContext = (): boolean =>
    prevTokenKind === 'operator' ||
    prevTokenKind === 'arrow' ||
    (prevTokenKind === 'keyword' && EXPR_BRACE_KEYWORDS.has(prevIdent));

  const pruneExprStacksAbove = (maxDepth: number): void => {
    while (classExprDepths.length > 0 && classExprDepths[classExprDepths.length - 1]! > maxDepth) {
      classExprDepths.pop();
    }
    while (funcExprDepths.length > 0 && funcExprDepths[funcExprDepths.length - 1]! > maxDepth) {
      funcExprDepths.pop();
    }
  };

  const blankChar = (ch: string): string => (ch === '\n' || ch === '\r' ? ch : ' ');

  let i = 0;
  while (i < len) {
    const ch = source[i]!;
    const next = i + 1 < len ? source[i + 1]! : '';

    // 1. 单行注释 // ...
    if (ch === '/' && next === '/') {
      while (i < len && source[i] !== '\n') {
        const c = source[i]!;
        maskedChars[i] = blankChar(c);
        strippedChars[i] = blankChar(c);
        depths[i] = depth;
        codeFlags[i] = 0;
        i += 1;
      }
      continue;
    }

    // 2. 多行注释 /* ... */
    if (ch === '/' && next === '*') {
      for (let k = 0; k < 2 && i < len; k += 1) {
        maskedChars[i] = ' ';
        strippedChars[i] = ' ';
        depths[i] = depth;
        codeFlags[i] = 0;
        i += 1;
      }
      while (i < len) {
        const c = source[i]!;
        const n = i + 1 < len ? source[i + 1]! : '';
        maskedChars[i] = blankChar(c);
        strippedChars[i] = blankChar(c);
        depths[i] = depth;
        codeFlags[i] = 0;
        i += 1;
        if (c === '*' && n === '/') {
          maskedChars[i] = ' ';
          strippedChars[i] = ' ';
          depths[i] = depth;
          codeFlags[i] = 0;
          i += 1;
          break;
        }
      }
      continue;
    }

    // 3. 单引号 / 双引号字符串
    if (ch === "'" || ch === '"') {
      const quote = ch;
      maskedChars[i] = ch;
      strippedChars[i] = ch;
      depths[i] = depth;
      codeFlags[i] = 0;
      i += 1;
      while (i < len) {
        const c = source[i]!;
        if (c === '\\') {
          maskedChars[i] = ' ';
          strippedChars[i] = c;
          depths[i] = depth;
          codeFlags[i] = 0;
          i += 1;
          if (i < len) {
            const esc = source[i]!;
            maskedChars[i] = blankChar(esc);
            strippedChars[i] = esc;
            depths[i] = depth;
            codeFlags[i] = 0;
            i += 1;
          }
          continue;
        }
        if (c === quote) {
          maskedChars[i] = c;
          strippedChars[i] = c;
          depths[i] = depth;
          codeFlags[i] = 0;
          i += 1;
          break;
        }
        maskedChars[i] = blankChar(c);
        strippedChars[i] = c;
        depths[i] = depth;
        codeFlags[i] = 0;
        i += 1;
      }
      prevTokenKind = 'value';
      prevIdent = '';
      prevWasDot = false;
      pendingAsyncExpr = false;
      nextBraceIsExpr = false;
      continue;
    }

    // 4. 模板字符串 `...` 与 `${...}` 续段
    if (ch === '`') {
      maskedChars[i] = '`';
      strippedChars[i] = '`';
      depths[i] = depth;
      codeFlags[i] = 0;
      i += 1;
      i = scanTemplateSegment(
        source,
        i,
        depth,
        maskedChars,
        strippedChars,
        depths,
        codeFlags,
        templateBraceStack,
      );
      if (templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === depth) {
        // 进入了 ${...} 表达式
        depth += 1;
        prevTokenKind = 'operator';
        prevIdent = '';
      } else {
        prevTokenKind = 'value';
        prevIdent = '';
      }
      prevWasDot = false;
      pendingAsyncExpr = false;
      nextBraceIsExpr = false;
      continue;
    }

    // 5. 模板表达式结束符 `}` -> 继续扫描同一模板字符串余下静态段
    if (
      ch === '}' &&
      templateBraceStack.length > 0 &&
      templateBraceStack[templateBraceStack.length - 1] === depth - 1
    ) {
      depth -= 1;
      pruneExprStacksAbove(depth);
      templateBraceStack.pop();
      maskedChars[i] = '}';
      strippedChars[i] = '}';
      depths[i] = depth;
      codeFlags[i] = 1;
      i += 1;
      i = scanTemplateSegment(
        source,
        i,
        depth,
        maskedChars,
        strippedChars,
        depths,
        codeFlags,
        templateBraceStack,
      );
      if (templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === depth) {
        depth += 1;
        prevTokenKind = 'operator';
        prevIdent = '';
      } else {
        prevTokenKind = 'value';
        prevIdent = '';
      }
      prevWasDot = false;
      pendingAsyncExpr = false;
      nextBraceIsExpr = false;
      continue;
    }

    // 6. 正则字面量 /.../flags
    if (
      ch === '/' &&
      (prevTokenKind === 'none' ||
        prevTokenKind === 'operator' ||
        prevTokenKind === 'stmt-end' ||
        prevTokenKind === 'arrow' ||
        (prevTokenKind === 'keyword' && REGEX_PREFIX_KEYWORDS.has(prevIdent)))
    ) {
      maskedChars[i] = '/';
      strippedChars[i] = '/';
      depths[i] = depth;
      codeFlags[i] = 0;
      i += 1;
      let inClass = false;
      while (i < len) {
        const c = source[i]!;
        if (c === '\n' || c === '\r') {
          break;
        }
        if (c === '\\') {
          maskedChars[i] = ' ';
          strippedChars[i] = c;
          depths[i] = depth;
          codeFlags[i] = 0;
          i += 1;
          if (i < len && source[i] !== '\n' && source[i] !== '\r') {
            maskedChars[i] = ' ';
            strippedChars[i] = source[i]!;
            depths[i] = depth;
            codeFlags[i] = 0;
            i += 1;
          }
          continue;
        }
        if (c === '[') {
          inClass = true;
        } else if (c === ']') {
          inClass = false;
        } else if (c === '/' && !inClass) {
          maskedChars[i] = '/';
          strippedChars[i] = '/';
          depths[i] = depth;
          codeFlags[i] = 0;
          i += 1;
          // flags
          while (i < len && isIdentPart(source.charCodeAt(i))) {
            maskedChars[i] = ' ';
            strippedChars[i] = source[i]!;
            depths[i] = depth;
            codeFlags[i] = 0;
            i += 1;
          }
          break;
        }
        maskedChars[i] = ' ';
        strippedChars[i] = c;
        depths[i] = depth;
        codeFlags[i] = 0;
        i += 1;
      }
      prevTokenKind = 'value';
      prevIdent = '';
      prevWasDot = false;
      pendingAsyncExpr = false;
      nextBraceIsExpr = false;
      continue;
    }

    // 7. 空白字符
    const cc = source.charCodeAt(i);
    if (isWhitespace(cc)) {
      maskedChars[i] = ch;
      strippedChars[i] = ch;
      depths[i] = depth;
      codeFlags[i] = 1;
      i += 1;
      continue;
    }

    // 8. 标识符 / 关键字
    if (isIdentStart(cc)) {
      const start = i;
      while (i < len && isIdentPart(source.charCodeAt(i))) {
        const c = source[i]!;
        maskedChars[i] = c;
        strippedChars[i] = c;
        depths[i] = depth;
        codeFlags[i] = 1;
        i += 1;
      }
      const word = source.slice(start, i);
      const wasDot = prevWasDot;
      prevWasDot = false;

      if (wasDot) {
        // 成员属性名（如 `obj.return` / `obj.new` / `obj.if(...)` / `p.catch(...)`）不按关键字处理
        pendingAsyncExpr = false;
        prevTokenKind = 'value';
        prevIdent = '';
        continue;
      }

      const exprCtx = isExprContext();

      if (word === 'async' && exprCtx) {
        pendingAsyncExpr = true;
      } else if (word === 'function' && (exprCtx || pendingAsyncExpr)) {
        funcExprDepths.push(depth);
        pendingAsyncExpr = false;
      } else if (word === 'class' && exprCtx) {
        classExprDepths.push(depth);
        pendingAsyncExpr = false;
      } else {
        pendingAsyncExpr = false;
      }

      if (REGEX_PREFIX_KEYWORDS.has(word) || word === 'default' || word === 'extends') {
        prevTokenKind = 'keyword';
        prevIdent = word;
      } else {
        prevTokenKind = 'value';
        prevIdent = word;
      }
      continue;
    }

    // 9. 数字字面量
    if (cc >= 48 && cc <= 57) {
      while (i < len && (isIdentPart(source.charCodeAt(i)) || source[i] === '.')) {
        const c = source[i]!;
        maskedChars[i] = c;
        strippedChars[i] = c;
        depths[i] = depth;
        codeFlags[i] = 1;
        i += 1;
      }
      prevTokenKind = 'value';
      prevIdent = '';
      prevWasDot = false;
      pendingAsyncExpr = false;
      nextBraceIsExpr = false;
      continue;
    }

    // 10. 双字符运算符：++ / -- / =>
    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      for (let k = 0; k < 2; k += 1) {
        maskedChars[i] = source[i]!;
        strippedChars[i] = source[i]!;
        depths[i] = depth;
        codeFlags[i] = 1;
        i += 1;
      }
      // 后缀 a++ / a-- 仍产出值（后续 `/` 为除法而非正则）；前缀 ++a / --a 为运算符
      prevTokenKind = prevTokenKind === 'value' ? 'value' : 'operator';
      prevIdent = '';
      prevWasDot = false;
      pendingAsyncExpr = false;
      nextBraceIsExpr = false;
      continue;
    }

    if (ch === '=' && next === '>') {
      for (let k = 0; k < 2; k += 1) {
        maskedChars[i] = source[i]!;
        strippedChars[i] = source[i]!;
        depths[i] = depth;
        codeFlags[i] = 1;
        i += 1;
      }
      prevTokenKind = 'arrow';
      prevIdent = '';
      prevWasDot = false;
      pendingAsyncExpr = false;
      nextBraceIsExpr = false;
      continue;
    }

    // 11. 括号与标点符号
    if (ch === '{') {
      const isExprPrefixBeforeObject: boolean =
        prevTokenKind === 'operator' ||
        (prevTokenKind === 'keyword' && (prevIdent === 'extends' || prevIdent === 'new'));
      const matchesClassExprBody: boolean =
        !nextBraceIsExpr &&
        !isExprPrefixBeforeObject &&
        classExprDepths.length > 0 &&
        classExprDepths[classExprDepths.length - 1] === depth;
      const isExprBrace: boolean =
        nextBraceIsExpr ||
        matchesClassExprBody ||
        prevTokenKind === 'operator' ||
        (prevTokenKind === 'keyword' && EXPR_BRACE_KEYWORDS.has(prevIdent));
      if (matchesClassExprBody) {
        classExprDepths.pop();
      }
      if (funcExprDepths.length > 0 && funcExprDepths[funcExprDepths.length - 1] === depth) {
        funcExprDepths.pop();
      }
      braceKinds.push(isExprBrace ? 'expr' : 'block');
      nextBraceIsExpr = false;
      pendingAsyncExpr = false;
      prevWasDot = false;
      maskedChars[i] = ch;
      strippedChars[i] = ch;
      depths[i] = depth;
      codeFlags[i] = 1;
      depth += 1;
      prevTokenKind = isExprBrace ? 'operator' : 'stmt-end';
      prevIdent = '';
      i += 1;
      continue;
    }

    if (ch === '(') {
      if (funcExprDepths.length > 0 && funcExprDepths[funcExprDepths.length - 1] === depth) {
        funcExprDepths.pop();
        parenKinds.push('func-expr-params');
      } else if (CONTROL_PAREN_KEYWORDS.has(prevIdent)) {
        parenKinds.push('control');
      } else {
        parenKinds.push('expr');
      }
      pendingAsyncExpr = false;
      nextBraceIsExpr = false;
      prevWasDot = false;
      maskedChars[i] = ch;
      strippedChars[i] = ch;
      depths[i] = depth;
      codeFlags[i] = 1;
      depth += 1;
      prevTokenKind = 'operator';
      prevIdent = '';
      i += 1;
      continue;
    }

    if (ch === '[') {
      pendingAsyncExpr = false;
      nextBraceIsExpr = false;
      prevWasDot = false;
      maskedChars[i] = ch;
      strippedChars[i] = ch;
      depths[i] = depth;
      codeFlags[i] = 1;
      depth += 1;
      prevTokenKind = 'operator';
      prevIdent = '';
      i += 1;
      continue;
    }

    if (ch === '}') {
      depth = Math.max(0, depth - 1);
      pruneExprStacksAbove(depth);
      const closedKind = braceKinds.pop() ?? 'block';
      maskedChars[i] = ch;
      strippedChars[i] = ch;
      depths[i] = depth;
      codeFlags[i] = 1;
      // 表达式块（对象字面量 / 函数表达式 / 类表达式）闭合后产出值，后续 `/` 必须按除法解析
      prevTokenKind = closedKind === 'expr' ? 'value' : 'stmt-end';
      prevIdent = '';
      prevWasDot = false;
      pendingAsyncExpr = false;
      nextBraceIsExpr = false;
      i += 1;
      continue;
    }

    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      pruneExprStacksAbove(depth);
      const closedParen = parenKinds.pop() ?? 'expr';
      maskedChars[i] = ch;
      strippedChars[i] = ch;
      depths[i] = depth;
      codeFlags[i] = 1;
      if (closedParen === 'func-expr-params') {
        nextBraceIsExpr = true;
        prevTokenKind = 'value';
      } else if (closedParen === 'control') {
        prevTokenKind = 'stmt-end';
        nextBraceIsExpr = false;
      } else {
        prevTokenKind = 'value';
        nextBraceIsExpr = false;
      }
      prevIdent = '';
      prevWasDot = false;
      pendingAsyncExpr = false;
      i += 1;
      continue;
    }

    if (ch === ']') {
      depth = Math.max(0, depth - 1);
      pruneExprStacksAbove(depth);
      maskedChars[i] = ch;
      strippedChars[i] = ch;
      depths[i] = depth;
      codeFlags[i] = 1;
      prevTokenKind = 'value';
      prevIdent = '';
      prevWasDot = false;
      pendingAsyncExpr = false;
      nextBraceIsExpr = false;
      i += 1;
      continue;
    }

    maskedChars[i] = ch;
    strippedChars[i] = ch;
    depths[i] = depth;
    codeFlags[i] = 1;
    prevTokenKind = ch === ';' ? 'stmt-end' : 'operator';
    prevIdent = '';
    prevWasDot = ch === '.' && next !== '.' && (i === 0 || source[i - 1] !== '.');
    if (ch !== '*') {
      pendingAsyncExpr = false;
      if (ch === ';') {
        while (funcExprDepths.length > 0 && funcExprDepths[funcExprDepths.length - 1]! >= depth) {
          funcExprDepths.pop();
        }
        while (classExprDepths.length > 0 && classExprDepths[classExprDepths.length - 1]! >= depth) {
          classExprDepths.pop();
        }
      }
    }
    nextBraceIsExpr = false;
    i += 1;
  }

  return {
    masked: maskedChars.join(''),
    commentStripped: strippedChars.join(''),
    depths,
    codeFlags,
  };
}

function scanTemplateSegment(
  source: string,
  startIndex: number,
  depth: number,
  maskedChars: string[],
  strippedChars: string[],
  depths: Int32Array,
  codeFlags: Uint8Array,
  templateBraceStack: number[],
): number {
  const len = source.length;
  let i = startIndex;
  while (i < len) {
    const c = source[i]!;
    if (c === '\\') {
      maskedChars[i] = ' ';
      strippedChars[i] = c;
      depths[i] = depth;
      codeFlags[i] = 0;
      i += 1;
      if (i < len) {
        const esc = source[i]!;
        maskedChars[i] = esc === '\n' || esc === '\r' ? esc : ' ';
        strippedChars[i] = esc;
        depths[i] = depth;
        codeFlags[i] = 0;
        i += 1;
      }
      continue;
    }
    if (c === '`') {
      maskedChars[i] = '`';
      strippedChars[i] = '`';
      depths[i] = depth;
      codeFlags[i] = 0;
      i += 1;
      return i;
    }
    if (c === '$' && i + 1 < len && source[i + 1] === '{') {
      maskedChars[i] = '$';
      strippedChars[i] = '$';
      depths[i] = depth;
      codeFlags[i] = 1;
      i += 1;
      maskedChars[i] = '{';
      strippedChars[i] = '{';
      depths[i] = depth;
      codeFlags[i] = 1;
      i += 1;
      templateBraceStack.push(depth);
      return i;
    }
    maskedChars[i] = c === '\n' || c === '\r' ? c : ' ';
    strippedChars[i] = c;
    depths[i] = depth;
    codeFlags[i] = 0;
    i += 1;
  }
  return i;
}

function buildLineStarts(source: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLineColFast(
  lineStarts: readonly number[],
  sourceLength: number,
  offset: number,
): { readonly line: number; readonly column: number } {
  const clamped = Math.max(0, Math.min(offset, sourceLength));
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid]! <= clamped) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return { line: lo + 1, column: clamped - lineStarts[lo]! + 1 };
}

function offsetToLineCol(source: string, offset: number): { readonly line: number; readonly column: number } {
  let line = 1;
  let lastNewline = -1;
  const clamped = Math.min(offset, source.length);
  for (let i = 0; i < clamped; i += 1) {
    if (source[i] === '\n') {
      line += 1;
      lastNewline = i;
    }
  }
  return { line, column: clamped - lastNewline };
}

const MAX_DIAGNOSTICS_PER_RULE = 50;

interface ForbiddenRule {
  readonly code: string;
  readonly message: string;
  readonly pattern: RegExp;
  readonly target: 'masked' | 'commentStripped';
}

const FORBIDDEN_RULES: readonly ForbiddenRule[] = [
  {
    code: 'FORBIDDEN_DYNAMIC_IMPORT',
    message: 'Dynamic import() is forbidden in behavior scripts.',
    pattern: /\bimport\s*\(/g,
    target: 'masked',
  },
  {
    code: 'FORBIDDEN_IMPORT',
    message: 'Module import syntax is forbidden in behavior scripts.',
    pattern: /\bimport\b(?!\s*\()/g,
    target: 'masked',
  },
  {
    code: 'FORBIDDEN_REQUIRE',
    message: 'require() is forbidden in behavior scripts.',
    pattern: /\b(?:require\s*\(|createRequire\b)/g,
    target: 'masked',
  },
  {
    code: 'FORBIDDEN_PROCESS',
    message: 'Access to "process" is forbidden in behavior scripts.',
    pattern: /\bprocess\b/g,
    target: 'masked',
  },
  {
    code: 'FORBIDDEN_CHILD_PROCESS',
    message: 'Reference to "child_process" is forbidden in behavior scripts.',
    pattern: /\bchild_process\b/g,
    target: 'masked',
  },
  {
    code: 'FORBIDDEN_CHILD_PROCESS',
    message: 'Reference to "child_process" module specifier is forbidden.',
    pattern: /['"`](?:node:)?child_process['"`]/g,
    target: 'commentStripped',
  },
  {
    code: 'FORBIDDEN_WORKER_THREADS',
    message: 'Reference to "worker_threads" is forbidden in behavior scripts.',
    pattern: /\bworker_threads\b/g,
    target: 'masked',
  },
  {
    code: 'FORBIDDEN_WORKER_THREADS',
    message: 'Reference to "worker_threads" module specifier is forbidden.',
    pattern: /['"`](?:node:)?worker_threads['"`]/g,
    target: 'commentStripped',
  },
  {
    code: 'FORBIDDEN_WORKER',
    message: 'Spawning Worker instances is forbidden in behavior scripts.',
    pattern: /\bWorker\b/g,
    target: 'masked',
  },
  {
    code: 'FORBIDDEN_SHARED_ARRAY_BUFFER',
    message: 'SharedArrayBuffer is forbidden in behavior scripts.',
    pattern: /\bSharedArrayBuffer\b/g,
    target: 'masked',
  },
  {
    code: 'FORBIDDEN_EVAL',
    message: 'eval() is forbidden in behavior scripts.',
    pattern: /\beval\b/g,
    target: 'masked',
  },
  {
    code: 'FORBIDDEN_FUNCTION_CTOR',
    message: 'Function constructor is forbidden in behavior scripts.',
    pattern: /\bFunction\b/g,
    target: 'masked',
  },
  {
    code: 'FORBIDDEN_PROTO',
    message: '__proto__ access is forbidden in behavior scripts.',
    pattern: /\b__proto__\b/g,
    target: 'masked',
  },
  {
    code: 'FORBIDDEN_PROTO',
    message: 'String-keyed __proto__ access is forbidden in behavior scripts.',
    pattern: /['"`]__proto__['"`]/g,
    target: 'commentStripped',
  },
  {
    code: 'FORBIDDEN_CONSTRUCTOR_CHAIN',
    message: 'constructor.constructor escape chain is forbidden in behavior scripts.',
    pattern: /\bconstructor\s*\.\s*constructor\b/g,
    target: 'masked',
  },
  {
    code: 'FORBIDDEN_CONSTRUCTOR_CHAIN',
    message: 'Bracket-indexed constructor escape chain is forbidden in behavior scripts.',
    pattern:
      /(?:\bconstructor|\[\s*['"`]constructor['"`]\s*\])\s*(?:\.\s*constructor\b|\[\s*['"`]constructor['"`]\s*\])/g,
    target: 'commentStripped',
  },
  {
    code: 'FORBIDDEN_UNICODE_ESCAPE',
    message: 'Unicode escape sequences in identifiers are forbidden in behavior scripts.',
    pattern: /\\u(?:\{[0-9a-fA-F]+\}|[0-9a-fA-F]{4})/g,
    target: 'masked',
  },
];

/**
 * 解析生效的体积上限：仅接受**有限正数**，其余（未传 / `<= 0` / 非有限数）视为不限制。
 * 返回 `null` 表示跳过体积检查。
 */
function resolveByteLimit(raw: number | undefined): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  const floored = Math.floor(raw);
  return floored > 0 ? floored : null;
}

/**
 * 对行动脚本源码执行纯静态安全检查。
 *
 * 体积检查仅在显式传入有限正数上限时生效（`maxBytes > 0`）；未传或 `<= 0` 表示不限制，
 * 此时语法与危险 API 规则照常全量运行。
 */
export function validateScriptStatic(
  code: unknown,
  options?: StaticValidatorOptions,
): StaticValidationResult {
  const maxBytes = resolveByteLimit(options?.maxBytes);

  if (typeof code !== 'string') {
    return {
      ok: false,
      diagnostics: [
        {
          code: 'INVALID_SOURCE_TYPE',
          message: `Script source must be a string, received ${typeof code}.`,
        },
      ],
    };
  }

  const diagnostics: ValidationDiagnostic[] = [];

  if (code.trim().length === 0) {
    diagnostics.push({
      code: 'EMPTY_SCRIPT',
      message: 'Script source must not be empty.',
    });
  }

  if (code.includes('\0')) {
    const pos = offsetToLineCol(code, code.indexOf('\0'));
    diagnostics.push({
      code: 'FORBIDDEN_NULL_BYTE',
      message: 'Script source must not contain NUL (\\0) bytes.',
      line: pos.line,
      column: pos.column,
    });
  }

  if (LONE_SURROGATE_RE.test(code)) {
    diagnostics.push({
      code: 'INVALID_UTF8',
      message: 'Script source contains invalid UTF-16 lone surrogate characters.',
    });
  }

  const byteLen = Buffer.byteLength(code, 'utf8');
  if (maxBytes !== null && byteLen > maxBytes) {
    diagnostics.push({
      code: 'SCRIPT_TOO_LARGE',
      message: `Script size ${byteLen} bytes exceeds maximum limit of ${maxBytes} bytes.`,
    });
  }

  // 超大脚本直接短路，避免在大文本上做词法扫描浪费 CPU
  if (maxBytes !== null && byteLen > maxBytes) {
    return { ok: false, diagnostics };
  }

  const scanned = scanJsSource(code);
  const lineStarts = buildLineStarts(code);
  const seen = new Set<string>();

  for (const rule of FORBIDDEN_RULES) {
    const haystack = rule.target === 'masked' ? scanned.masked : scanned.commentStripped;
    rule.pattern.lastIndex = 0;
    let ruleHits = 0;
    let match: RegExpExecArray | null;
    while ((match = rule.pattern.exec(haystack)) !== null) {
      const pos = offsetToLineColFast(lineStarts, code.length, match.index);
      const dedupeKey = `${rule.code}:${pos.line}:${pos.column}`;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        diagnostics.push({
          code: rule.code,
          message: rule.message,
          line: pos.line,
          column: pos.column,
        });
        ruleHits += 1;
        if (ruleHits >= MAX_DIAGNOSTICS_PER_RULE) {
          break;
        }
      }
      if (match[0].length === 0) {
        rule.pattern.lastIndex += 1;
      }
    }
  }

  if (diagnostics.length > 0) {
    return { ok: false, diagnostics };
  }
  return { ok: true };
}

/**
 * 静态安全校验器类封装。
 *
 * `maxBytes` 省略 / `0` / 负数表示不限制体积（与 `validateScriptStatic` 语义一致）。
 */
export class StaticValidator {
  readonly #maxBytes: number | undefined;

  constructor(options?: StaticValidatorOptions) {
    this.#maxBytes = options?.maxBytes;
  }

  validate(code: unknown): StaticValidationResult {
    return validateScriptStatic(
      code,
      this.#maxBytes !== undefined ? { maxBytes: this.#maxBytes } : undefined,
    );
  }
}
