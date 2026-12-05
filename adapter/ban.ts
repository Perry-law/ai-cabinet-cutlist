// 仅 L0 验收用，不参与孔位生成。
// 保真边界：raw 保留整个输入及元素原文；xml 保留属性顺序、未知嵌套和文本节点。
// 数值视图只读，不提供重序列化/加工指令，不解析 DTD 或外部实体。
type Vec3 = [number, number, number];
export interface XmlAttribute { name: string; value: string; raw: string }
export interface XmlLeaf { kind: 'text' | 'comment' | 'cdata' | 'processing'; raw: string }
export interface XmlElement {
  kind: 'element'; name: string; attributes: Record<string, string>;
  attributeList: XmlAttribute[]; children: (XmlElement | XmlLeaf)[]; raw: string;
}
export interface BanHole {
  kind: string; face: string; diameter: string; width?: string;
  depth: number; start: Vec3; end: Vec3; isCuted: string;
  processAssignment: 'current-operation' | 'outside-current-operation' | 'unspecified';
  name: string; raw: string; attributes: Record<string, string>;
}
export interface BanBoard {
  code: string; name: string; width: number; height: number; thickness: number;
  material: string; grain: string; edgeFBLR: string; outline: Vec3[]; holes: BanHole[];
  unsupported: { raw: string; reason: string }[];
  raw: string; planeRaw: string; attributes: Record<string, string>; xml: XmlElement;
}
const xmlError = (message: string): never => { throw new Error(`BAN XML: ${message}`); };
const namePattern = /^[A-Za-z_:][A-Za-z0-9_.:-]*/;
function decode(raw: string): string {
  let result = '', start = 0;
  while (start < raw.length) {
    const at = raw.indexOf('&', start);
    if (at < 0) { result += raw.slice(start); break; }
    result += raw.slice(start, at);
    const end = raw.indexOf(';', at + 1);
    if (end < 0) xmlError('未闭合实体引用');
    const entity = raw.slice(at + 1, end);
    const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    if (Object.hasOwn(named, entity)) result += named[entity];
    else {
      if (!/^#(?:[0-9]+|x[0-9a-fA-F]+)$/.test(entity)) xmlError(`未知实体 &${entity};`);
      const cp = entity.startsWith('#x') ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      if (!(cp === 9 || cp === 10 || cp === 13 || (cp >= 32 && cp <= 0xd7ff) ||
        (cp >= 0xe000 && cp <= 0xfffd) || (cp >= 0x10000 && cp <= 0x10ffff))) xmlError('非法 XML 字符');
      result += String.fromCodePoint(cp);
    }
    start = end + 1;
  }
  return result;
}
/** 有限 XML 子集：注释/CDATA/PI、单/双引号属性、成对或自闭合元素。
 * 未知元素仍建树；DTD/实体声明显式拒绝，从不访问文件或网络。
 */
function parseXml(source: string): XmlElement {
  for (const char of source) {
    const cp = char.codePointAt(0)!;
    if (!(cp === 9 || cp === 10 || cp === 13 || (cp >= 32 && cp <= 0xd7ff) ||
      (cp >= 0xe000 && cp <= 0xfffd) || (cp >= 0x10000 && cp <= 0x10ffff))) xmlError('非法 XML 原文字符');
  }
  let pos = 0; const stack: { el: XmlElement; start: number }[] = []; let root: XmlElement | undefined;
  const addLeaf = (kind: XmlLeaf['kind'], raw: string) => {
    const parent = stack.at(-1)?.el;
    if (parent) parent.children.push({ kind, raw });
    else if (kind === 'text' && raw.replace(/^\uFEFF/, '').trim()) xmlError('根节点外存在文本');
  };
  const skipSpace = () => { while (pos < source.length && /\s/.test(source[pos]!)) pos++; };
  const name = (): string => {
    const match = source.slice(pos).match(namePattern); if (!match) return xmlError(`位置 ${pos} 缺少合法名称`);
    pos += match[0].length; return match[0];
  };
  while (pos < source.length) {
    const start = pos;
    if (source[pos] !== '<') {
      const end = source.indexOf('<', pos); pos = end < 0 ? source.length : end;
      const raw = source.slice(start, pos); if (raw.includes(']]>')) xmlError('文本中出现 ]]>');
      decode(raw); addLeaf('text', raw); continue;
    }
    if (source.startsWith('<!--', pos)) {
      const end = source.indexOf('-->', pos + 4); if (end < 0) xmlError('未闭合注释');
      if (source.slice(pos + 4, end).includes('--')) xmlError('注释内部含 --');
      pos = end + 3; addLeaf('comment', source.slice(start, pos)); continue;
    }
    if (source.startsWith('<![CDATA[', pos)) {
      if (!stack.length) xmlError('CDATA 位于根节点外');
      const end = source.indexOf(']]>', pos + 9); if (end < 0) xmlError('未闭合 CDATA');
      pos = end + 3; addLeaf('cdata', source.slice(start, pos)); continue;
    }
    if (source.startsWith('<?', pos)) {
      const end = source.indexOf('?>', pos + 2); if (end < 0) xmlError('未闭合处理指令');
      if (!namePattern.test(source.slice(pos + 2))) xmlError('非法处理指令');
      pos = end + 2; addLeaf('processing', source.slice(start, pos)); continue;
    }
    if (source.startsWith('<!', pos)) xmlError('不支持 DTD/声明');
    if (source.startsWith('</', pos)) {
      pos += 2; const close = name(); skipSpace(); if (source[pos++] !== '>') xmlError('非法结束标签');
      const current = stack.pop(); if (!current) return xmlError(`结束标签没有对应开始：${close}`);
      if (current.el.name !== close) xmlError(`结束标签不配对：${close}`);
      current.el.raw = source.slice(current.start, pos); continue;
    }
    pos++; const tag = name();
    const el: XmlElement = { kind: 'element', name: tag, attributes: Object.create(null) as Record<string, string>, attributeList: [], children: [], raw: '' };
    let closed = false;
    while (pos < source.length) {
      const before = pos; skipSpace();
      if (source.startsWith('/>', pos)) { pos += 2; closed = true; break; }
      if (source[pos] === '>') { pos++; break; }
      if (pos === before) xmlError('属性之间缺少空白');
      const attrStart = pos, attrName = name();
      if (Object.hasOwn(el.attributes, attrName)) xmlError(`重复属性 ${attrName}`);
      skipSpace(); if (source[pos++] !== '=') xmlError('属性缺少 ='); skipSpace();
      const quote = source[pos++] ?? ''; if (quote !== '"' && quote !== "'") xmlError('属性必须加引号');
      const end = source.indexOf(quote, pos); if (end < 0) xmlError('未闭合属性');
      const valueRaw = source.slice(pos, end); if (valueRaw.includes('<')) xmlError('属性内非法 <');
      const value = decode(valueRaw); pos = end + 1;
      el.attributes[attrName] = value;
      el.attributeList.push({ name: attrName, value, raw: source.slice(attrStart, pos) });
    }
    if (source[pos - 1] !== '>') xmlError('未闭合开始标签');
    const parent = stack.at(-1)?.el;
    if (parent) parent.children.push(el);
    else { if (root) xmlError('多个根元素'); root = el; }
    if (closed) el.raw = source.slice(start, pos);
    else stack.push({ el, start });
  }
  if (stack.length) xmlError('未闭合元素');
  if (!root) return xmlError('缺少根元素'); return root;
}
const elements = (el: XmlElement): XmlElement[] => el.children.filter((x): x is XmlElement => x.kind === 'element');
function descendants(el: XmlElement): XmlElement[] { return [el, ...elements(el).flatMap(descendants)]; }
const required = (el: XmlElement, key: string): string => {
  const value = el.attributes[key]; if (value === undefined) return xmlError(`${el.name} 缺少 ${key}`); return value;
};
const number = (value: string): number => {
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.trim())) return xmlError(`非法数值 ${value}`);
  const n = Number(value); if (!Number.isFinite(n)) return xmlError(`非有限数 ${value}`); return n;
};
const vector = (value: string): Vec3 => {
  const parts = value.trim().split(/\s+/); if (parts.length !== 3) return xmlError(`坐标非三元组 ${value}`);
  return parts.map(number) as Vec3;
};
export function parseBan(raw: string): BanBoard {
  const xml = parseXml(raw), planes = descendants(xml).filter(el => el.name === 'Plane');
  if (planes.length !== 1) return xmlError(`需要恰好一个 Plane，实际 ${planes.length}`);
  const plane = planes[0]!, thickness = number(required(plane, 'Thickness'));
  const holes: BanHole[] = [], outline: Vec3[] = [], unsupported: BanBoard['unsupported'] = [];
  const preserveUnknown = (el: XmlElement) => {
    unsupported.push({ raw: el.raw, reason: descendants(el).some(x => /arc/i.test(x.name))
      ? 'HOLE_UNSUPPORTED_ARC：只读保留原文，不消费曲线' : `未知元素 ${el.name}：只读保留原文` });
  };
  for (const el of elements(plane)) {
    if (el.name === 'Outline') {
      for (const point of elements(el)) {
        if (point.name === 'Point') outline.push(vector(required(point, 'Value')));
        else preserveUnknown(point);
      }
    } else if (['HoleV', 'HoleH', 'SlotL'].includes(el.name)) {
      const start = vector(required(el, 'Start')), end = vector(required(el, 'End'));
      const face = required(el, 'Face'), isCuted = required(el, 'IsCuted');
      const isSlot = el.name === 'SlotL';
      const diameter = isSlot ? '' : required(el, 'Diameter');
      if (!isSlot) number(diameter); else number(required(el, 'Width'));
      // SlotL 的起终点是槽底，不是钻孔轴；深度从其声明的 A/B 面测量。
      if (isSlot && face !== 'A' && face !== 'B') xmlError(`SlotL 未支持的面 ${face}`);
      const depth = isSlot ? Math.max(...[start[2], end[2]].map(z => face === 'A' ? -z : thickness + z))
        : Math.hypot(...start.map((v, i) => v - end[i]!));
      if (!Number.isFinite(depth)) xmlError('加工深度非有限');
      holes.push({ kind: el.name, face, diameter, ...(isSlot ? { width: required(el, 'Width') } : {}),
        depth, start, end, isCuted, processAssignment: isCuted === '-1' ? 'outside-current-operation'
          : isCuted === '0' ? 'current-operation' : 'unspecified',
        name: el.attributes.Name ?? '', raw: el.raw, attributes: el.attributes });
      for (const nested of elements(el)) preserveUnknown(nested);
    } else preserveUnknown(el);
  }
  // 容器之外的未知结构也保留；根及其子树的原文始终可从 xml/raw 获取。
  for (const el of elements(xml)) if (el !== plane && !descendants(el).includes(plane)) preserveUnknown(el);
  return { code: required(plane, 'Code'), name: required(plane, 'Name'), width: number(required(plane, 'Width')),
    height: number(required(plane, 'Hight')), thickness, material: required(plane, 'Material'),
    grain: required(plane, 'Grain'), edgeFBLR: required(plane, 'EdgeFBLR'), outline, holes, unsupported,
    raw, planeRaw: plane.raw, attributes: plane.attributes, xml };
}
