// 大板 NC 的轨迹形状分类（体检用）。
//
// 为什么单独成模块：旧版体检脚本用 `^(G\d+|M\d+)` 取「行首第一个 G 码」，
// 于是 `G90G2` 被读成 `G90`，圆弧检测**从头到尾没生效过**，
// 才得出「0/1282 文件含弧」和「96.1% 是矩形」两个错结论（GPT 复核 C1/C2）。
//
// 这里的规则：
//   - 一行的 G 词全部读出（`G90G2` → [90,2]，`G02` → [2]），运动码取最后出现的 0/1/2/3；
//   - 坐标 / I / J / R / F 按词取值；
//   - 含弧的块**单列**，不参与矩形判定，也不从分母里悄悄消失；
//   - G1 不足 5 条的块标 `unknown`，同样计数；
//   - 矩形判定要同时满足「所有点落在外接矩形边上」和「面积等于外接矩形面积」。

/** 一行 NC 解析结果（`motion` / `Z` 已按模态继承）。 */
export interface NcOp {
  motion: 0 | 1 | 2 | 3 | null;
  /** 行内出现的全部 G 数值（如 `G90G2` → [90, 2]）。 */
  gcodes: number[];
  words: Record<string, number>;
  /** 该行是否处于 G91 增量模式。增量坐标本模块**不解析**，只如实标出来。 */
  incremental: boolean;
}

const WORD = /([A-Z])(-?\d*\.?\d+)/g;

/**
 * 去掉注释但**保留被注释夹住的代码**：
 *   - `(...)` 是 CNC 的行内注释，可以出现在行中间（`G90(粗切)G2 X..`），直接按 `(` 截断会吞掉真 G2；
 *   - `;` 与 `//` 是行尾注释，从它们开始整段丢掉，否则注释里的 `G2` 会被当成真弧。
 * 空行返回 null。
 */
function stripComments(line: string): string | null {
  let s = line.replace(/\([^)]*\)/g, ' ');          // 行内注释：挖掉，不截断
  const cut = Math.min(...[s.indexOf(';'), s.indexOf('//')].filter(i => i >= 0).concat([s.length]));
  s = s.slice(0, cut).trim();
  return s || null;
}

export function parseNc(text: string): NcOp[] {
  const out: NcOp[] = [];
  let motion: NcOp['motion'] = null;
  let modalZ: number | undefined;
  let incremental = false;
  for (const raw of text.split(/\r?\n/)) {
    const s = stripComments(raw);
    if (!s) continue;
    const words: Record<string, number> = {};
    for (const m of s.matchAll(WORD)) words[m[1]!] = Number(m[2]);
    const gcodes = [...s.matchAll(/G(\d+(?:\.\d+)?)/g)].map(m => Number(m[1]));
    for (const g of gcodes) if (g === 0 || g === 1 || g === 2 || g === 3) motion = g as 0 | 1 | 2 | 3;
    if (gcodes.includes(91)) incremental = true;
    if (gcodes.includes(90)) incremental = false;
    if (words.Z !== undefined) modalZ = words.Z;
    else if (modalZ !== undefined && out.length) { /* Z 模态：下面按需继承 */ }
    // Z 模态继承：行内没写 Z 时沿用上一行的 Z（`G1 X.. Y..` 仍在下切深）
    const z = words.Z !== undefined ? words.Z : modalZ;
    const inherited = words.Z === undefined && z !== undefined ? { ...words, Z: z } : words;
    out.push({ motion, gcodes, words: inherited, incremental });
  }
  return out;
}

/** 按「G0 抬到安全高、下一行降低」切块。`safeZ` 一般取文件里出现过的最大 Z。 */
export function splitBlocks(ops: readonly NcOp[], safeZ: number): NcOp[][] {
  const res: NcOp[][] = [];
  let cur: NcOp[] | null = null;
  for (let i = 0; i < ops.length; i++) {
    const o = ops[i]!;
    if (o.motion === 0 && o.words.Z === safeZ) {
      const nx = ops[i + 1];
      if (nx && nx.motion === 0 && (nx.words.Z ?? Infinity) < safeZ) {
        if (cur) res.push(cur);
        cur = [o];
        continue;
      }
    }
    if (cur) cur.push(o);
  }
  if (cur) res.push(cur);
  return res;
}

export type BlockShape =
  | { kind: 'rect'; w: number; h: number }
  | { kind: 'arc' }
  | { kind: 'other'; reason: string }
  | { kind: 'unknown'; reason: string };

const shoelace = (pts: readonly [number, number][]): number => {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i]!;
    const [x2, y2] = pts[(i + 1) % pts.length]!;
    a += x1 * y2 - x2 * y1;
  }
  return Math.abs(a) / 2;
};

/**
 * @param cutZ 开穿深度（文件里最深的 Z）。**只用切到位的点构成轮廓**：
 *   斜坡起刀点还悬在第一刀高度上，算进轮廓会把外接矩形撑大一圈，
 *   旧统计就是这么把矩形判成「面积不等于外接矩形」的。
 */
export function classifyBlock(block: readonly NcOp[], cutZ: number): BlockShape {
  // 增量坐标本模块不解析：如实标 unknown，不拿它冒充矩形（GPT 复验 §4）
  if (block.some(o => o.incremental)) return { kind: 'unknown', reason: 'G91 增量坐标，未解析' };
  if (block.some(o => o.gcodes.includes(2) || o.gcodes.includes(3)))
    return { kind: 'arc' };
  const g1 = block.filter(o => o.motion === 1 && o.words.Z === cutZ &&
    o.words.X !== undefined && o.words.Y !== undefined);
  if (g1.length < 5) return { kind: 'unknown', reason: `G1 只有 ${g1.length} 条` };
  const pts: [number, number][] = [];
  for (const o of g1) {
    const p: [number, number] = [Math.round(o.words.X! * 1000) / 1000, Math.round(o.words.Y! * 1000) / 1000];
    const last = pts.at(-1);
    if (!last || last[0] !== p[0] || last[1] !== p[1]) pts.push(p);
  }
  if (pts.length < 4) return { kind: 'unknown', reason: `去重后只有 ${pts.length} 个点` };
  // 必须**闭合**：首尾同点。此前会自动补一条边，把没走完的轨迹也算成矩形。
  const closed = pts.length > 1 && pts[0]![0] === pts.at(-1)![0] && pts[0]![1] === pts.at(-1)![1];
  if (!closed) return { kind: 'unknown', reason: '轨迹未闭合' };
  const ring = pts.slice(0, -1);
  // 简单性：环上不能有重复顶点（重复 = 自我重访，可能不是一条外轮廓）
  const seen = new Set<string>();
  for (const [x, y] of ring) {
    const k = `${x},${y}`;
    if (seen.has(k)) return { kind: 'unknown', reason: '轨迹自我重访（非简单环）' };
    seen.add(k);
  }
  const xs = pts.map(p => p[0]);
  const ys = pts.map(p => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const w = x1 - x0, h = y1 - y0;
  if (!(w > 0 && h > 0)) return { kind: 'unknown', reason: '外接矩形退化' };
  const onEdge = ring.every(([x, y]) =>
    Math.abs(x - x0) < 1e-6 || Math.abs(x - x1) < 1e-6 || Math.abs(y - y0) < 1e-6 || Math.abs(y - y1) < 1e-6);
  const sameArea = Math.abs(shoelace(ring) - w * h) < Math.max(1e-6, w * h * 1e-6);
  if (onEdge && sameArea) return { kind: 'rect', w, h };
  return { kind: 'other', reason: onEdge ? '面积不等于外接矩形' : '点不在外接矩形边上' };
}

/** 文件级汇总。 */
export interface FileScan {
  hasArc: boolean;
  arcs: number;
  counts: Record<BlockShape['kind'], number>;
}

export function scanNcText(text: string): FileScan {
  const ops = parseNc(text);
  const scan: FileScan = { hasArc: false, arcs: 0, counts: { rect: 0, arc: 0, other: 0, unknown: 0 } };
  // 数弧放在最前面：文件里一个正 Z 都没有时，也必须如实报出「含弧」
  // （此前先按 Z 提前 return，导致 `hasArc=false` —— GPT 复验 §4）。
  for (const o of ops) {
    if (o.gcodes.includes(2)) { scan.arcs++; scan.hasArc = true; }
    if (o.gcodes.includes(3)) { scan.arcs++; scan.hasArc = true; }
  }
  const allZ = ops.map(o => o.words.Z).filter((z): z is number => z !== undefined);
  if (!allZ.length) {
    if (ops.length) scan.counts.unknown++;   // 没有任何 Z：整份按 unknown 计，不丢形状也不猜
    return scan;
  }
  const deepest = Math.min(...allZ);
  for (const b of splitBlocks(ops, Math.max(...allZ))) {
    scan.counts[classifyBlock(b, deepest).kind]++;
  }
  return scan;
}
