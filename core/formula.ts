export type FormulaErrorCode = 'SYNTAX' | 'PAREN_MISMATCH' | 'UNKNOWN_PARAM' | 'DIV_ZERO' | 'TYPE_ERROR';
export class FormulaError extends Error {
  constructor(public readonly code: FormulaErrorCode, message: string) {
    super(message); this.name = 'FormulaError';
  }
}

type Tok =
  | { t: 'num'; v: number } | { t: 'param'; v: string }
  | { t: 'bool'; v: boolean }
  | { t: 'op'; v: string } | { t: 'lp' } | { t: 'rp' } | { t: 'q' } | { t: 'colon' };

const OPS = ['>=', '<=', '==', '!=', '&&', '||', '>', '<', '+', '-', '*', '/', '^', '!'];

function tokenize(src: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { i++; continue; }
    if (c === '(') { toks.push({ t: 'lp' }); i++; continue; }
    if (c === ')') { toks.push({ t: 'rp' }); i++; continue; }
    if (c === '?') { toks.push({ t: 'q' }); i++; continue; }
    if (c === ':') { toks.push({ t: 'colon' }); i++; continue; }
    if (c === '[') {
      const j = src.indexOf(']', i);
      if (j < 0) throw new FormulaError('PAREN_MISMATCH', `参数占位缺少 ]：${src}`);
      toks.push({ t: 'param', v: src.slice(i + 1, j) }); i = j + 1; continue;
    }
    if (c >= '0' && c <= '9' || c === '.') {
      const m = /^\d+(\.\d+)?|^\.\d+/.exec(src.slice(i));
      if (!m) throw new FormulaError('SYNTAX', `无法识别数字：${src.slice(i)}`);
      toks.push({ t: 'num', v: parseFloat(m[0]) }); i += m[0].length; continue;
    }
    if (src.startsWith('true', i) && !/[A-Za-z0-9_]/.test(src[i + 4] ?? '')) {
      toks.push({ t: 'bool', v: true }); i += 4; continue;
    }
    if (src.startsWith('false', i) && !/[A-Za-z0-9_]/.test(src[i + 5] ?? '')) {
      toks.push({ t: 'bool', v: false }); i += 5; continue;
    }
    const op = OPS.find(o => src.startsWith(o, i));
    if (op) { toks.push({ t: 'op', v: op }); i += op.length; continue; }
    throw new FormulaError('SYNTAX', `无法识别的字符「${c}」：${src}`);
  }
  return toks;
}

type Ast =
  | { k: 'num'; v: number }
  | { k: 'boollit'; v: boolean }
  | { k: 'param'; name: string }
  | { k: 'bin'; op: '+' | '-' | '*' | '/' | '^'; l: Ast; r: Ast }
  | { k: 'un'; op: '-' | '!'; x: Ast }
  | { k: 'cmp'; op: '>' | '>=' | '<' | '<=' | '==' | '!='; l: Ast; r: Ast }
  | { k: 'and'; l: Ast; r: Ast }
  | { k: 'or'; l: Ast; r: Ast }
  | { k: 'if'; c: Ast; a: Ast; b: Ast };

class Parser {
  private pos = 0;
  constructor(private toks: Tok[]) {}
  private peek(): Tok | undefined { return this.toks[this.pos]; }
  private eatOp(...vs: string[]): string | undefined {
    const t = this.peek();
    if (t?.t === 'op' && vs.includes(t.v)) { this.pos++; return t.v; }
    return undefined;
  }
  parseTernary(): Ast {
    const cond = this.parseOr();
    if (!this.peek() || this.peek()!.t !== 'q') return cond;
    this.pos++;
    const a = this.parseTernary();
    const ct = this.peek();
    if (!ct || ct.t !== 'colon') throw new FormulaError('SYNTAX', '三元表达式缺少 :');
    this.pos++;
    const b = this.parseTernary();
    return { k: 'if', c: cond, a, b };
  }
  parseOr(): Ast {
    let l = this.parseAnd();
    while (this.eatOp('||')) { l = { k: 'or', l, r: this.parseAnd() }; }
    return l;
  }
  parseAnd(): Ast {
    let l = this.parseCmp();
    while (this.eatOp('&&')) { l = { k: 'and', l, r: this.parseCmp() }; }
    return l;
  }
  parseCmp(): Ast {
    const l = this.parseAdd();
    const op = this.eatOp('>', '>=', '<', '<=', '==', '!=');
    if (!op) return l;
    const r = this.parseAdd();
    return { k: 'cmp', op: op as '>' | '>=' | '<' | '<=' | '==' | '!=', l, r };
  }
  parseAdd(): Ast {
    let l = this.parseMul();
    for (;;) {
      const op = this.eatOp('+', '-');
      if (!op) return l;
      l = { k: 'bin', op: op as '+' | '-', l, r: this.parseMul() };
    }
  }
  parseMul(): Ast {
    let l = this.parseUnary();
    for (;;) {
      const op = this.eatOp('*', '/');
      if (!op) return l;
      l = { k: 'bin', op: op as '*' | '/', l, r: this.parseUnary() };
    }
  }
  parseUnary(): Ast {
    if (this.eatOp('-')) return { k: 'un', op: '-', x: this.parseUnary() };
    if (this.eatOp('!')) return { k: 'un', op: '!', x: this.parseUnary() };
    return this.parsePow();
  }
  parsePow(): Ast {
    const base = this.parsePrimary();
    if (!this.eatOp('^')) return base;
    return { k: 'bin', op: '^', l: base, r: this.parseUnary() }; // 右结合
  }
  parsePrimary(): Ast {
    const t = this.peek();
    if (!t) throw new FormulaError('SYNTAX', '表达式意外结束');
    if (t.t === 'num') { this.pos++; return { k: 'num', v: t.v }; }
    if (t.t === 'bool') { this.pos++; return { k: 'boollit', v: t.v }; }
    if (t.t === 'param') { this.pos++; return { k: 'param', name: t.v }; }
    if (t.t === 'lp') {
      this.pos++;
      const v = this.parseTernary();
      const nt = this.peek();
      if (!nt || nt.t !== 'rp') throw new FormulaError('PAREN_MISMATCH', '括号不匹配：缺少 )');
      this.pos++;
      return v;
    }
    throw new FormulaError('SYNTAX', `此处不应出现「${JSON.stringify(t)}」`);
  }
  parseAll(): Ast {
    const v = this.parseTernary();
    if (this.pos !== this.toks.length) {
      const rest = this.toks[this.pos]!;
      if (rest.t === 'rp') throw new FormulaError('PAREN_MISMATCH', '括号不匹配：多余的 )');
      throw new FormulaError('SYNTAX', '表达式尾部有多余内容');
    }
    return v;
  }
}

type Val = { k: 'n'; v: number } | { k: 'b'; v: boolean };
const num = (x: Val): number => {
  if (x.k !== 'n') throw new FormulaError('TYPE_ERROR', '此处需要数值，实际是布尔');
  return x.v;
};
const bool = (x: Val): boolean => {
  if (x.k !== 'b') throw new FormulaError('TYPE_ERROR', '此处需要布尔，实际是数值');
  return x.v;
};

function astType(a: Ast): 'n' | 'b' {
  switch (a.k) {
    case 'num': case 'param': return 'n';
    case 'boollit': return 'b';
    case 'bin': return 'n';
    case 'un': return a.op === '-' ? 'n' : 'b';
    case 'cmp': case 'and': case 'or': return 'b';
    case 'if': {
      const ta = astType(a.a), tb = astType(a.b);
      if (ta !== tb) throw new FormulaError('TYPE_ERROR', '三元两臂类型必须一致');
      return ta;
    }
  }
}

function ev(a: Ast, params: Record<string, number>): Val {
  switch (a.k) {
    case 'num': return { k: 'n', v: a.v };
    case 'boollit': return { k: 'b', v: a.v };
    case 'param': {
      const v = params[a.name];
      if (v === undefined) throw new FormulaError('UNKNOWN_PARAM', `未知参数 [${a.name}]`);
      return { k: 'n', v };
    }
    case 'un': {
      const x = ev(a.x, params);
      return a.op === '-' ? { k: 'n', v: -num(x) } : { k: 'b', v: !bool(x) };
    }
    case 'bin': {
      const l = num(ev(a.l, params));
      const r = num(ev(a.r, params));
      if (a.op === '+') return { k: 'n', v: l + r };
      if (a.op === '-') return { k: 'n', v: l - r };
      if (a.op === '*') return { k: 'n', v: l * r };
      if (a.op === '^') return { k: 'n', v: Math.pow(l, r) };
      if (r === 0) throw new FormulaError('DIV_ZERO', '除零');
      return { k: 'n', v: l / r };
    }
    case 'cmp': {
      const l = num(ev(a.l, params));
      const r = num(ev(a.r, params));
      const v = a.op === '>' ? l > r : a.op === '>=' ? l >= r : a.op === '<' ? l < r
        : a.op === '<=' ? l <= r : a.op === '==' ? l === r : l !== r;
      return { k: 'b', v };
    }
    case 'and': {
      const lv = bool(ev(a.l, params));
      if (!lv) return { k: 'b', v: false };
      return { k: 'b', v: bool(ev(a.r, params)) };
    }
    case 'or': {
      const lv = bool(ev(a.l, params));
      if (lv) return { k: 'b', v: true };
      return { k: 'b', v: bool(ev(a.r, params)) };
    }
    case 'if': {
      const c = bool(ev(a.c, params));
      astType(a); // 校验两臂类型一致（不触发未选中臂的求值）
      return ev(c ? a.a : a.b, params);
    }
  }
}

export function evaluate(expr: string, params: Record<string, number>): number {
  return num(ev(new Parser(tokenize(expr)).parseAll(), params));
}
export function evaluateBool(expr: string, params: Record<string, number>): boolean {
  return bool(ev(new Parser(tokenize(expr)).parseAll(), params));
}
