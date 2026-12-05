"""modeler CSV → DSH 排样 专用适配器。
合同（spec §2A.3）：保薄 keep_9mm=True；material×thickness 双键分组；
封边裁决前成品尺寸透传（不调 machining_rules.cutting_blank）。"""
import collections, csv, json, os, sys
from pathlib import Path

# Packaged layout keeps pytools beside adapter; source launches inject the configured local tool path.
DEFAULT_DSH_TOOLS = Path(__file__).resolve().parent.parent / 'pytools'
DSH = os.environ.get('DSH_TOOLS_DIR', str(DEFAULT_DSH_TOOLS))
sys.path.insert(0, DSH)
from nest_sheets import load_parts, pack_parts_best  # noqa: E402


def _sniff_dialect(csv_path):
    # 与 DSH load_parts 完全一致的方言探测（读同样本、同分隔符候选）
    with open(csv_path, 'r', encoding='utf-8-sig', newline='') as f:
        sample = f.read(4096)
    try:
        return csv.Sniffer().sniff(sample, delimiters=',\t;')
    except csv.Error:
        return csv.excel


def read_src_ids(csv_path):
    # 按与 load_parts 相同的方言解析源 panel_id 并按 qty 展开（qty>1 时第 i 件为 panel_id#i）。
    # 空 id 或展开后重复 id 一律报错拒绝（GPT 二轮 B4：不许静默填空丢板件身份）。
    dialect = _sniff_dialect(csv_path)
    src_ids = []
    with open(csv_path, newline='', encoding='utf-8-sig') as f:
        for n, row in enumerate(csv.DictReader(f, dialect=dialect), 1):
            pid = (row.get('panel_id') or '').strip()
            if not pid:
                raise ValueError(f'第 {n} 行 panel_id 为空：拒绝静默丢失板件身份')
            try:
                qty = int(float(row.get('qty') or 1))
            except ValueError:
                qty = 1
            qty = max(1, qty)
            src_ids.extend([pid] if qty == 1 else [f'{pid}#{i}' for i in range(1, qty + 1)])
    dup = sorted(i for i, c in collections.Counter(src_ids).items() if c > 1)
    if dup:
        raise ValueError(f'展开后 panel_id 重复（{dup[:5]} 等）：拒绝回填歧义身份')
    return src_ids


def load_modeler_parts(csv_path):
    # DSH load_parts 走 Path.open，只吃 Path 不吃 str
    parts = load_parts(Path(csv_path), keep_9mm=True)
    # DSH 把板件 id 重编为 P001… 且不读 panel_id 列，追溯链断；这里按行序用源 panel_id 回填。
    src_ids = read_src_ids(csv_path)
    assert len(src_ids) == len(parts), (
        f'源 id 序列({len(src_ids)})与板件数({len(parts)})不等长：'
        'CSV 可能含被 DSH 跳过的坏行，无法安全回填')
    for p, sid in zip(parts, src_ids):
        p.id = sid
    return parts


def _container(sheet, margin, kerf):
    w, h = sheet
    return w - 2 * margin + kerf, h - 2 * margin + kerf


def nest(csv_path, sheet=(2440.0, 1220.0), kerf=7.0, margin=3.0, seed=42):
    parts = load_modeler_parts(csv_path)
    groups = collections.defaultdict(list)
    for p in parts:
        groups[(p.material, round(p.thickness, 1))].append(p)
    result = {}
    for (mat, t), ps in sorted(groups.items(), key=lambda kv: (str(kv[0][0]), kv[0][1])):
        cw, ch = _container(sheet, margin, kerf)
        sheets, _strategy, _info = pack_parts_best(ps, cw, ch, kerf, True,
                                                   random_trials=24, seed=seed)
        result[f'{mat}|{t}'] = len(sheets)
    return result


def nest_json(csv_path, sheet=(2440.0, 1220.0), kerf=7.0, margin=3.0, seed=42):
    """返回以大板左上角为原点的排样结果。

    x 向右，y 向下。w/h 为板件外形尺寸，件间距参与求解但不计入外形。
    求解坐标以可用空间为基准，回填大板坐标时在 x、y 方向各加一次板边留空。
    """
    parts = load_modeler_parts(csv_path)
    groups = collections.defaultdict(list)
    for p in parts:
        groups[(p.material, round(p.thickness, 1))].append(p)
    out_groups = []
    for (mat, t), ps in sorted(groups.items(), key=lambda kv: (str(kv[0][0]), kv[0][1])):
        cw, ch = _container(sheet, margin, kerf)
        sheets, _strategy, _info = pack_parts_best(ps, cw, ch, kerf, True,
                                                   random_trials=24, seed=seed)
        used = 0.0
        out_sheets = []
        for i, sh in enumerate(sheets):
            pls = []
            for pl in sh.placements:
                x, y = pl.x + margin, pl.y + margin
                used += pl.w * pl.h
                src = pl.part.id  # load_modeler_parts 已回填源 panel_id（qty>1 为 #i）
                pls.append({
                    'srcId': src,
                    'panelId': src.split('#')[0],
                    'cabinetId': pl.part.cabinet_id,
                    'name': pl.part.name,
                    'x': round(x, 3), 'y': round(y, 3),
                    'w': round(pl.w, 3), 'h': round(pl.h, 3),
                    'rotated': bool(pl.part.rotated),
                    'grain': pl.part.grain,
                })
            out_sheets.append({'index': i, 'placements': pls})
        n = len(sheets)
        sheet_area = sheet[0] * sheet[1]
        out_groups.append({
            'material': mat, 'thickness': t,
            'sheets': out_sheets, 'sheetCount': n,
            'utilization': used / (sheet_area * n) if n else 0.0,
        })
    return {'groups': out_groups}


if __name__ == '__main__':
    import argparse

    ap = argparse.ArgumentParser(description='modeler CSV → DSH 排样适配器')
    ap.add_argument('csv', help='modeler 切板单 CSV')
    ap.add_argument('--json-placements', action='store_true',
                    help='输出 spec §6.2 排样 placements JSON（stdout 只有 JSON）')
    # DSH 内部参数仍叫 kerf，语义是件间距；旧命令行作为兼容别名保留。
    ap.add_argument('--part-gap', '--kerf', dest='part_gap', type=float, default=7.0)
    ap.add_argument('--stock-trim', '--margin', dest='stock_trim', type=float, default=3.0)
    ap.add_argument('--sheet', default='2440x1220', help='大板 长x宽，如 2440x1220')
    ap.add_argument('--seed', type=int, default=42)
    args = ap.parse_args()
    sheet = tuple(float(v) for v in args.sheet.lower().split('x'))
    if len(sheet) != 2 or min(sheet) <= 0:
        ap.error(f'--sheet 格式应为 长x宽，收到 {args.sheet!r}')
    if args.json_placements:
        print(json.dumps(nest_json(args.csv, sheet=sheet, kerf=args.part_gap,
                                   margin=args.stock_trim, seed=args.seed), ensure_ascii=False))
    else:
        print(json.dumps(nest(args.csv, sheet=sheet, kerf=args.part_gap,
                              margin=args.stock_trim, seed=args.seed), ensure_ascii=False, indent=1))
