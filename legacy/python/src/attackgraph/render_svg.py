"""Deterministic SVG renderer.

The drawing is a **graph-driven layered layout**:

* every visible edge contributes to a topological rank (longest path), so a
  node sits to the right of the nodes it follows in logic/time;
* nodes inside one rank are ordered by a deterministic barycenter sweep to
  reduce edge crossings, falling back to insertion order;
* one chain is one task canvas.  Cross-task information is not drawn as an
  edge; a communication node shows a small `↗ chain/node` reference chip, and
  the viewer uses it to open the other canvas.

Same projection -> byte-identical SVG.  No timestamps, no font measurement,
no randomness, no set iteration.
"""

from __future__ import annotations

from xml.sax.saxutils import escape

from .model import STATUS_STYLE, TYPE_STYLE, canonical_type

MARGIN = 40
HEADER_H = 152
TOP_PAD = 14
COLUMN_GAP = 120
ROW_GAP = 40
BACK_GAP = 18
FOOTER_H = 64
PAD_X = 14
TITLE_H = 18
BODY_H = 16
BOTTOM = 24
HEADER_STRIP = 24
MIN_W = 280
MAX_W = 440
CELL = 7

STATUS_ORDER = ("success", "fail", "partial", "running", "ready", "abandoned")

# Shared visual tokens: node headers, badges and legends all use the same
# strip height, pill radius and dark chip fill.
STRIP_H = 20
PILL_RADIUS = 8
CHIP_FILL = "#0d0d1a"
PANEL_FILL = "#10101b"
HEADER_FILL = "#1b1b2b"
PANEL_STROKE = "#2c2c42"
MUTED = "#8890a4"
MUTED_DIM = "#66708a"
TYPE_ORDER = ("observation", "indicator", "asset", "action", "exploit",
              "vulnerability", "goal", "milestone", "report", "communication")

WIDE_RANGES = (
    (0x1100, 0x115F), (0x2E80, 0xA4CF), (0xAC00, 0xD7A3),
    (0xF900, 0xFAFF), (0xFE30, 0xFE4F), (0xFF00, 0xFF60),
    (0xFFE0, 0xFFE6), (0x1F300, 0x1FAFF), (0x20000, 0x3FFFD),
)
ZERO_RANGES = ((0x0300, 0x036F), (0x200B, 0x200F), (0xFE00, 0xFE0F))


def _cells(text: str) -> int:
    total = 0
    for ch in text:
        code = ord(ch)
        if ch == "\t":
            total += 4
            continue
        if code < 32 or code == 127:
            continue
        if any(lo <= code <= hi for lo, hi in ZERO_RANGES):
            continue
        if code < 128:
            total += 1
        elif any(lo <= code <= hi for lo, hi in WIDE_RANGES):
            total += 2
        else:
            total += 1
    return total


def _wrap(text: str, max_cells: int) -> list[str]:
    text = text or ""
    if _cells(text) <= max_cells:
        return [text]
    out: list[str] = []
    current = ""
    cells = 0
    last_space = -1
    for ch in text:
        width = _cells(ch)
        if cells + width > max_cells and current:
            if last_space > len(current) // 2:
                out.append(current[:last_space])
                current = current[last_space + 1:]
            else:
                out.append(current)
                current = ""
            cells = _cells(current)
            last_space = current.rfind(" ")
        current += ch
        cells += width
        if ch == " ":
            last_space = len(current) - 1
    if current:
        out.append(current)
    return out or [""]


def _truncate_cells(text: str, limit: int = 16) -> str:
    if _cells(text) <= limit:
        return text
    out: list[str] = []
    used = 0
    for char in text:
        width = _cells(char)
        if used + width > limit - 1:
            break
        out.append(char)
        used += width
    return "".join(out) + "…"


def _attr(value: object) -> str:
    return escape(str(value), {'"': "&quot;", "'": "&apos;"})


def _text(value: object, x: float, y: float, **attrs: object) -> str:
    parts = [f"{key.replace('_', '-')}='{_attr(val)}'" for key, val in attrs.items()]
    return (f"<text x='{x:g}' y='{y:g}' {' '.join(parts)}>"
            f"{escape(_clean(str(value)))}</text>")


def _clean(text: str) -> str:
    return "".join(ch for ch in text if ch in "\n\t" or ord(ch) >= 32)


def _overlaps(
    rect: tuple[float, float, float, float],
    obstacles: list[tuple[float, float, float, float]],
) -> bool:
    x1, y1, x2, y2 = rect
    for ox1, oy1, ox2, oy2 in obstacles:
        if x1 < ox2 + 2 and x2 + 2 > ox1 and y1 < oy2 + 2 and y2 + 2 > oy1:
            return True
    return False


def _place_label(
    text: str,
    anchor: tuple[float, float],
    obstacles: list[tuple[float, float, float, float]],
) -> tuple[float, float, float, float]:
    label = _truncate_cells(text)
    width = _cells(label) * 7 + 10
    height = 16
    ax, ay = anchor
    candidates = [
        (ax + 10, ay - height / 2),
        (ax - width - 10, ay - height / 2),
        (ax - width / 2, ay - height - 10),
        (ax - width / 2, ay + 10),
        (ax + 10, ay - height - 10),
        (ax - width - 10, ay + 10),
        (ax + 24, ay - height / 2),
        (ax - width - 24, ay - height / 2),
    ]
    for x, y in candidates:
        x = max(8, x)
        rect = (x, y, x + width, y + height)
        if not _overlaps(rect, obstacles):
            return rect
    x = max(8, candidates[0][0])
    return (x, candidates[0][1], x + width, candidates[0][1] + height)


def _pill_width(text: str, font: float = 6.0, pad: float = 14.0) -> float:
    return _cells(text) * font + pad


def _pill(text: str, x: float, y: float, color: str, *, width: float | None = None,
          height: float = 16, font_size: float = 8, text_color: str | None = None,
          align_right: bool = False, fill: str = CHIP_FILL) -> list[str]:
    """Rounded chip shared by status badges, legends and ref annotations."""
    width = width or _pill_width(text)
    if align_right:
        x -= width
    return [
        f"<rect x='{x:g}' y='{y:g}' width='{width:g}' height='{height:g}' "
        f"rx='{PILL_RADIUS}' fill='{fill}' stroke='{color}' stroke-opacity='0.7'/>",
        _text(text, x + width / 2, y + height / 2 + 3.5, text_anchor="middle",
              font_size=font_size, letter_spacing="0.6",
              fill=text_color or color, font_family="monospace"),
    ]


# --------------------------------------------------------------------- layout


def _desired_width(node: dict) -> int:
    widest = 0
    for line in [node["title"], *node.get("lines", [])]:
        widest = max(widest, _cells(line))
    return max(MIN_W, min(MAX_W, widest * CELL + PAD_X * 2 + 10))


def _node_height(node: dict, max_cells: int) -> tuple[list[str], list[str], int]:
    title_lines = _wrap(node["title"], max_cells)
    body: list[str] = []
    for line in node.get("lines", []):
        body.extend(_wrap(line, max_cells))
    height = HEADER_STRIP + 12 + len(title_lines) * TITLE_H + len(body) * BODY_H + BOTTOM
    return title_lines, body, max(88, height)


def _visible_graph(projection: dict) -> tuple[list[dict], list[dict]]:
    nodes = [n for n in projection["nodes"] if not n.get("archived")]
    ids = {n["id"] for n in nodes}
    edges = [e for e in projection["edges"]
             if e["from"] in ids and e["to"] in ids and e["from"] != e["to"]]
    return nodes, edges


def _compute_ranks(nodes: list[dict], edges: list[dict]) -> dict[str, int]:
    """Longest-path rank in the edge DAG.

    A node is one rank to the right of the furthest predecessor, so every
    forward edge points rightwards.  Cycles are broken in insertion order so
    the function always terminates; the leftover back edges are routed below
    the graph later.
    """
    ids = [n["id"] for n in nodes]
    succ: dict[str, list[str]] = {nid: [] for nid in ids}
    indeg: dict[str, int] = {nid: 0 for nid in ids}
    for edge in edges:
        succ[edge["from"]].append(edge["to"])
        indeg[edge["to"]] += 1

    rank = {nid: 0 for nid in ids}
    resolved: set[str] = set()
    queue = [nid for nid in ids if indeg[nid] == 0]
    cursor = 0
    while len(resolved) < len(ids):
        if cursor >= len(queue):
            forced = next(nid for nid in ids if nid not in resolved)
            queue.append(forced)
        nid = queue[cursor]
        cursor += 1
        if nid in resolved:
            continue
        resolved.add(nid)
        for target in succ[nid]:
            # Edges into an already-resolved node are the back edges that
            # close a cycle; they must not push that node's rank further.
            if target not in resolved:
                rank[target] = max(rank[target], rank[nid] + 1)
            indeg[target] -= 1
            if indeg[target] == 0 and target not in resolved:
                queue.append(target)
    return rank


def _initial_columns(nodes: list[dict], rank: dict[str, int]) -> dict[int, list[str]]:
    columns: dict[int, list[str]] = {}
    for node in nodes:
        columns.setdefault(rank[node["id"]], []).append(node["id"])
    return {r: columns[r] for r in sorted(columns)}


def _neighbor_maps(edges: list[dict]) -> tuple[dict[str, list[str]], dict[str, list[str]]]:
    prev: dict[str, list[str]] = {}
    nxt: dict[str, list[str]] = {}
    for edge in edges:
        prev.setdefault(edge["to"], []).append(edge["from"])
        nxt.setdefault(edge["from"], []).append(edge["to"])
    return prev, nxt


def _pack_columns(columns: dict[int, list[str]],
                  heights: dict[str, int]) -> dict[str, int]:
    tops: dict[str, int] = {}
    for r in sorted(columns):
        y = HEADER_H + TOP_PAD
        for nid in columns[r]:
            tops[nid] = y
            y += heights[nid] + ROW_GAP
    return tops


def _order_columns(nodes: list[dict], edges: list[dict], rank: dict[str, int],
                   heights: dict[str, int]) -> tuple[dict[int, list[str]],
                                                       dict[str, int]]:
    """Barycenter sweeps: keep nodes close to the neighbours they connect to."""
    columns = _initial_columns(nodes, rank)
    prev_map, next_map = _neighbor_maps(edges)
    tops = _pack_columns(columns, heights)
    index = {n["id"]: i for i, n in enumerate(nodes)}
    ranks = sorted(columns)
    for sweep in range(4):
        left_to_right = sweep % 2 == 0
        mapping = prev_map if left_to_right else next_map
        targets = ranks[1:] if left_to_right else list(reversed(ranks))[1:]
        for r in targets:
            keyed: list[tuple[tuple[float, int], str]] = []
            for nid in columns[r]:
                neighbours = [m for m in mapping.get(nid, []) if m in tops]
                if neighbours:
                    bary = sum(tops[m] + heights[m] / 2
                               for m in neighbours) / len(neighbours)
                else:
                    bary = tops[nid] + heights[nid] / 2
                keyed.append(((bary, index[nid]), nid))
            keyed.sort()
            columns[r] = [nid for _key, nid in keyed]
        tops = _pack_columns(columns, heights)
    return columns, tops


def _layout(projection: dict) -> dict:
    nodes, edges = _visible_graph(projection)
    if not nodes:
        return {
            "geo": {}, "columns": {}, "ranks": {}, "col_geo": [],
            "col_by_rank": {}, "width": 900, "height": HEADER_H + FOOTER_H,
            "back_corridor": 0, "back_ord": {}, "same_ord": {},
        }

    widths: dict[str, int] = {}
    heights: dict[str, int] = {}
    texts: dict[str, tuple[list[str], list[str]]] = {}
    for node in nodes:
        width = _desired_width(node)
        max_cells = max(10, (width - PAD_X * 2) // CELL)
        title_lines, body_lines, height = _node_height(node, max_cells)
        widths[node["id"]] = width
        heights[node["id"]] = height
        texts[node["id"]] = (title_lines, body_lines)

    rank = _compute_ranks(nodes, edges)
    columns, tops = _order_columns(nodes, edges, rank, heights)

    col_by_rank: dict[int, dict] = {}
    col_geo: list[dict] = []
    x = MARGIN
    for r in sorted(columns):
        col_w = max(widths[nid] for nid in columns[r])
        entry = {"rank": r, "x": x, "w": col_w}
        col_by_rank[r] = entry
        col_geo.append(entry)
        x += col_w + COLUMN_GAP
    content_right = x - COLUMN_GAP

    geo: dict[str, dict] = {}
    for node in nodes:
        nid = node["id"]
        r = rank[nid]
        entry = col_by_rank[r]
        title_lines, body_lines = texts[nid]
        geo[nid] = {
            "node": node,
            "rank": r,
            "x": entry["x"] + (entry["w"] - widths[nid]) // 2,
            "y": tops[nid],
            "w": widths[nid],
            "h": heights[nid],
            "title_lines": title_lines,
            "body_lines": body_lines,
        }

    back_edges = [e for e in edges if rank[e["to"]] < rank[e["from"]]]
    back_ord = {id(edge): i for i, edge in enumerate(back_edges)}
    same_ord: dict[int, int] = {}
    same_counts: dict[int, int] = {}
    for edge in edges:
        fr = rank[edge["from"]]
        if fr == rank[edge["to"]]:
            same_ord[id(edge)] = same_counts.get(fr, 0)
            same_counts[fr] = same_counts.get(fr, 0) + 1

    content_bottom = max(tops[nid] + heights[nid] for nid in heights)
    if back_edges:
        back_corridor = content_bottom + 36
        bottom = back_corridor + (len(back_edges) - 1) * BACK_GAP + 56
    else:
        back_corridor = content_bottom + 36
        bottom = content_bottom + 64

    return {
        "geo": geo,
        "columns": columns,
        "ranks": rank,
        "col_geo": col_geo,
        "col_by_rank": col_by_rank,
        "width": max(content_right + MARGIN, 900),
        "height": bottom,
        "back_corridor": back_corridor,
        "back_ord": back_ord,
        "same_ord": same_ord,
    }


# ----------------------------------------------------------------------- edges


def _common_tracks(layout: dict, ranks: list[int]) -> list[tuple[float, float]]:
    """Vertical bands that are free of nodes in every intermediate column."""
    bands: list[tuple[float, float]] | None = None
    geo = layout["geo"]
    for r in ranks:
        column = layout["columns"].get(r, [])
        current: list[tuple[float, float]] = []
        previous_bottom: float | None = None
        for nid in column:
            entry = geo[nid]
            if previous_bottom is not None:
                current.append((previous_bottom + 8, entry["y"] - 8))
            previous_bottom = entry["y"] + entry["h"]
        if previous_bottom is not None:
            current.append((previous_bottom + 8, previous_bottom + 30))
        if bands is None:
            bands = current
        else:
            intersection: list[tuple[float, float]] = []
            for a, b in bands:
                for c, d in current:
                    lo, hi = max(a, c), min(b, d)
                    if hi - lo >= 4:
                        intersection.append((lo, hi))
            bands = intersection
        if not bands:
            return []
    return bands or []


def _edge_routes(edges: list[dict], layout: dict) -> list[tuple[dict, str, tuple]]:
    """Return (edge, SVG path, label anchor) for every drawable edge."""
    routes: list[tuple[dict, str, tuple]] = []
    geo = layout["geo"]
    track_use: dict[tuple[float, float], int] = {}
    for edge in edges:
        a = geo.get(edge["from"])
        b = geo.get(edge["to"])
        if a is None or b is None:
            continue
        fr, tr = a["rank"], b["rank"]
        if fr == tr:
            # Same rank: bracket out through the gap on the right.
            ordinal = layout["same_ord"].get(id(edge), 0)
            column = layout["col_by_rank"][fr]
            corridor = column["x"] + column["w"] + 26 + ordinal * 12
            sx = a["x"] + a["w"]
            sy = a["y"] + a["h"] // 2
            tx = b["x"] + b["w"]
            ty = b["y"] + b["h"] // 2
            d = (f"M {sx},{sy} L {corridor},{sy} "
                 f"L {corridor},{ty} L {tx},{ty}")
            routes.append((edge, d, (corridor, (sy + ty) / 2)))
        elif tr - fr > 1:
            # Long forward edge: step through the free bands between the
            # intermediate columns so it never crosses a node box.
            bands = _common_tracks(layout, list(range(fr + 1, tr)))
            sx = a["x"] + a["w"]
            sy = a["y"] + a["h"] // 2
            tx = b["x"]
            ty = b["y"] + b["h"] // 2
            x1 = layout["col_by_rank"][fr]["x"] + layout["col_by_rank"][fr]["w"] + 26
            x2 = layout["col_by_rank"][tr]["x"] - 26
            if bands:
                desired = (sy + ty) / 2
                band = min(bands, key=lambda pair: abs(
                    min(max(desired, pair[0] + 3), pair[1] - 3) - desired))
                lo, hi = band
                base = min(max(desired, lo + 3), hi - 3)
                used = track_use.get(band, 0)
                track_use[band] = used + 1
                y = min(max(base + (used % 3 - 1) * 6, lo + 3), hi - 3)
                path = (f"M {sx},{sy} L {x1},{sy} L {x1},{y:g} "
                        f"L {x2},{y:g} L {x2},{ty} L {tx},{ty}")
                routes.append((edge, path, ((x1 + x2) / 2, y)))
            else:
                span = max(1, tx - sx)
                bend = max(30, int(span * 0.45))
                path = (f"M {sx},{sy} C {sx + bend},{sy} "
                        f"{tx - bend},{ty} {tx},{ty}")
                routes.append((edge, path, ((sx + tx) / 2, (sy + ty) / 2)))
        elif tr > fr:
            # Adjacent forward edge: an S-curve into the target's left side.
            sx = a["x"] + a["w"]
            sy = a["y"] + a["h"] // 2
            tx = b["x"]
            ty = b["y"] + b["h"] // 2
            span = max(1, tx - sx)
            bend = max(30, int(span * 0.45))
            d = f"M {sx},{sy} C {sx + bend},{sy} {tx - bend},{ty} {tx},{ty}"
            routes.append((edge, d, ((sx + tx) / 2, (sy + ty) / 2)))
        else:
            # Back edge: run below the graph, then up into the target.
            ordinal = layout["back_ord"].get(id(edge), 0)
            corridor = layout["back_corridor"] + ordinal * BACK_GAP
            sx = a["x"] + a["w"] // 2
            sy = a["y"] + a["h"]
            tx = b["x"] + b["w"] // 2
            ty = b["y"] + b["h"]
            d = (f"M {sx},{sy} L {sx},{corridor} "
                 f"L {tx},{corridor} L {tx},{ty}")
            routes.append((edge, d, ((sx + tx) / 2, corridor)))
    return routes


# ---------------------------------------------------------------------- shapes


def _shape(node: dict, geo: dict) -> list[str]:
    """Every node uses the same rounded rectangle.  Type lives in the header."""
    x, y, w, h = geo["x"], geo["y"], geo["w"], geo["h"]
    stroke, fill, _ = STATUS_STYLE[node["status"]]
    return [
        f"<rect x='{x}' y='{y}' width='{w}' height='{h}' rx='10' fill='{fill}' "
        f"stroke='{stroke}' stroke-width='2'/>",
        f"<rect x='{x}' y='{y}' width='5' height='{h}' rx='2' fill='{stroke}' "
        f"opacity='0.9'/>",
    ]


def _icon(node_type: str, cx: float, cy: float, color: str) -> str:
    stroke = f"stroke='{color}' stroke-width='1.5' fill='none'"
    if node_type == "observation":
        return (f"<path d='M {cx - 6},{cy} Q {cx},{cy - 6} {cx + 6},{cy} "
                f"Q {cx},{cy + 6} {cx - 6},{cy} Z' {stroke}/>"
                f"<circle cx='{cx}' cy='{cy}' r='1.8' fill='{color}'/>")
    if node_type == "indicator":
        return (f"<circle cx='{cx - 1.5}' cy='{cy - 1.5}' r='3.8' {stroke}/>"
                f"<line x1='{cx + 1.4}' y1='{cy + 1.4}' x2='{cx + 5}' y2='{cy + 5}' "
                f"stroke='{color}' stroke-width='1.8'/>")
    if node_type == "asset":
        return (f"<rect x='{cx - 5}' y='{cy - 5}' width='10' height='10' rx='1.5' {stroke}/>"
                f"<line x1='{cx - 5}' y1='{cy - 1.5}' x2='{cx + 5}' y2='{cy - 1.5}' "
                f"stroke='{color}' stroke-width='1'/>"
                f"<line x1='{cx - 5}' y1='{cy + 2}' x2='{cx + 5}' y2='{cy + 2}' "
                f"stroke='{color}' stroke-width='1'/>")
    if node_type == "action":
        return (f"<polygon points='{cx - 3.5},{cy - 5} {cx + 5},{cy} "
                f"{cx - 3.5},{cy + 5}' fill='{color}'/>")
    if node_type == "exploit":
        return (f"<polygon points='{cx + 1},{cy - 6} {cx - 4},{cy + 1} {cx - 1},{cy + 1} "
                f"{cx - 2},{cy + 6} {cx + 4},{cy - 1} {cx + 1},{cy - 1}' "
                f"fill='{color}'/>")
    if node_type == "vulnerability":
        return (f"<polygon points='{cx},{cy - 5.5} {cx + 5.5},{cy + 4.5} "
                f"{cx - 5.5},{cy + 4.5}' {stroke}/>"
                f"<line x1='{cx}' y1='{cy - 1.5}' x2='{cx}' y2='{cy + 1.5}' "
                f"stroke='{color}' stroke-width='1.4'/>"
                f"<circle cx='{cx}' cy='{cy + 3}' r='0.8' fill='{color}'/>")
    if node_type == "goal":
        return (f"<circle cx='{cx}' cy='{cy}' r='5.5' {stroke}/>"
                f"<circle cx='{cx}' cy='{cy}' r='2.5' {stroke}/>"
                f"<circle cx='{cx}' cy='{cy}' r='0.9' fill='{color}'/>")
    if node_type == "milestone":
        return (f"<line x1='{cx - 4}' y1='{cy - 6}' x2='{cx - 4}' y2='{cy + 6}' "
                f"stroke='{color}' stroke-width='1.8'/>"
                f"<polygon points='{cx - 4},{cy - 6} {cx + 5},{cy - 3} "
                f"{cx - 4},{cy + 1}' fill='{color}'/>")
    if node_type == "report":
        return (f"<polygon points='{cx - 4},{cy - 5} {cx + 1},{cy - 5} {cx + 4},{cy - 2} "
                f"{cx + 4},{cy + 5} {cx - 4},{cy + 5}' {stroke}/>"
                f"<line x1='{cx - 1}' y1='{cy - 1}' x2='{cx + 2}' y2='{cy - 1}' "
                f"stroke='{color}' stroke-width='1'/>")
    # communication
    return (f"<rect x='{cx - 5}' y='{cy - 5}' width='10' height='7' rx='2' {stroke}/>"
            f"<polygon points='{cx - 2},{cy + 2} {cx + 1},{cy + 2} {cx - 2},{cy + 5}' "
            f"fill='{color}'/>")


def _ref_text(node: dict) -> str:
    refs = node.get("refs") or []
    if not refs:
        return ""
    first = refs[0]
    suffix = f" +{len(refs) - 1}" if len(refs) > 1 else ""
    return f"↗ {first}{suffix}"


def _node_svg(geo: dict) -> list[str]:
    node = geo["node"]
    x, y, w, h = geo["x"], geo["y"], geo["w"], geo["h"]
    stroke, _fill, title_color = STATUS_STYLE[node["status"]]
    node_type = canonical_type(node["type"]) or "observation"
    type_label = TYPE_STYLE[node_type]
    out = [f"<g id='node-{escape(node['id'], {chr(34): '&quot;'})}'>", *_shape(node, geo)]

    out.append(f"<rect x='{x + 8}' y='{y + 7}' width='{w - 16}' height='{STRIP_H}' "
               f"rx='4' fill='{HEADER_FILL}' stroke='{stroke}' stroke-opacity='0.35'/>")
    out.append(f"<line x1='{x + 10}' y1='{y + 7 + STRIP_H - 1}' "
               f"x2='{x + w - 10}' y2='{y + 7 + STRIP_H - 1}' stroke='{stroke}' "
               f"stroke-opacity='0.8'/>")
    out.append(_icon(node_type, x + 22, y + 17, stroke))
    out.append(_text(type_label, x + 34, y + 21, font_size=9, letter_spacing="1.1",
                     fill=title_color, font_family="monospace"))
    badge = node["status"].upper()
    out.extend(_pill(badge, x + w - 12, y + 9, stroke, width=_pill_width(badge, 6, 12),
                     font_size=8, text_color=title_color, align_right=True))

    cursor = y + HEADER_STRIP + 20
    for line in geo["title_lines"]:
        out.append(_text(line, x + PAD_X, cursor, font_size=14, font_weight="bold",
                         fill=title_color,
                         font_family="'Noto Sans CJK SC', 'Noto Sans', sans-serif"))
        cursor += TITLE_H
    for line in geo["body_lines"]:
        out.append(_text(line, x + PAD_X, cursor, font_size=11, fill="#cfcfdd",
                         font_family="'Noto Sans CJK SC', 'Noto Sans', monospace"))
        cursor += BODY_H

    # Cross-canvas reference: the only out-of-canvas link.  Communication
    # nodes show it as a neutral chip; the viewer opens the referenced canvas.
    ref_label = _ref_text(node)
    if ref_label:
        id_cells = _cells(node["id"])
        available = max(24, w - PAD_X * 2 - id_cells * 6 - 20)
        limit = max(4, int(available / 6))
        ref_label = _truncate_cells(ref_label, limit)
        ref_width = min(available, _cells(ref_label) * 6 + 12)
        out.extend(_pill(ref_label, x + PAD_X, y + h - 20, PANEL_STROKE,
                         width=ref_width, height=13, font_size=7,
                         text_color=MUTED_DIM))
    out.append(_text(node["id"], x + w - 10, y + h - 8, font_size=9, fill=stroke,
                     opacity="0.65", text_anchor="end", font_family="monospace"))
    out.append("</g>")
    return out


def render_svg(projection: dict) -> bytes:
    layout = _layout(projection)
    width, height = layout["width"], layout["height"]
    nodes = projection["nodes"]
    visible = [n for n in nodes if not n.get("archived")]
    out: list[str] = [
        "<?xml version='1.0' encoding='UTF-8'?>",
        f"<svg xmlns='http://www.w3.org/2000/svg' width='{width}' height='{height}' "
        f"viewBox='0 0 {width} {height}'>",
        "<defs>",
    ]
    for status in STATUS_ORDER:
        color = STATUS_STYLE[status][0]
        out.append(f"<marker id='arrow-{status}' viewBox='0 0 10 10' refX='9' refY='5' "
                   f"markerWidth='6' markerHeight='6' orient='auto-start-reverse'>"
                   f"<path d='M 0 0 L 10 5 L 0 10 z' fill='{color}'/></marker>")
    out.append("</defs>")
    out.append("<rect width='100%' height='100%' fill='#0d0d1a'/>")

    out.append(_text(projection["title"], width // 2, 32, text_anchor="middle",
                     font_size=22, fill="#ffd700",
                     font_family="'Noto Sans CJK SC', 'Noto Sans', sans-serif"))
    agent = projection.get("agent") or ""
    out.append(_text(f"{agent} · rev {projection['revision']}", width - MARGIN, 32,
                     text_anchor="end", font_size=11, fill="#8899aa",
                     font_family="monospace"))

    out.append(_text("状态", MARGIN, 60, font_size=9, fill=MUTED_DIM,
                     font_family="monospace"))
    lx = MARGIN + 32
    for status in STATUS_ORDER:
        stroke, fill, title_color = STATUS_STYLE[status]
        label = LEGEND_ZH[status]
        pill_w = _cells(label) * 7 + 16
        out.append(f"<rect x='{lx}' y='46' width='{pill_w}' height='18' rx='9' "
                   f"fill='{fill}' stroke='{stroke}' stroke-opacity='0.8'/>")
        out.append(_text(label, lx + pill_w / 2, 58.5, text_anchor="middle",
                         font_size=9, fill=title_color,
                         font_family="'Noto Sans CJK SC', sans-serif"))
        lx += pill_w + 8

    out.append(_text("类型", MARGIN, 92, font_size=9, fill=MUTED_DIM,
                     font_family="monospace"))
    for row_index, row in enumerate((TYPE_ORDER[:6], TYPE_ORDER[6:])):
        baseline = 92 + row_index * 20
        tx = MARGIN + 32
        for node_type in row:
            out.append(_icon(node_type, tx + 7, baseline - 4, MUTED))
            label = TYPE_STYLE[node_type]
            out.append(_text(label, tx + 17, baseline, font_size=8.5, fill=MUTED,
                             font_family="monospace"))
            tx += 17 + _cells(label) * 6 + 18

    note = ("一画布 = 一个任务；跨任务信息用 COMMUNICATION 节点引用（↗ chain/node）")
    note_limit = max(20, int((width - 2 * MARGIN) / 6.5))
    out.append(_text(_truncate_cells(note, note_limit), MARGIN, 134,
                     font_size=10, fill="#5f6880",
                     font_family="'Noto Sans CJK SC', sans-serif"))

    _, drawable_edges = _visible_graph(projection)
    obstacles: list[tuple[float, float, float, float]] = [
        (g["x"] - 4, g["y"] - 4, g["x"] + g["w"] + 4, g["y"] + g["h"] + 4)
        for g in layout["geo"].values()
    ]
    for edge, path, anchor in _edge_routes(drawable_edges, layout):
        color = STATUS_STYLE[edge.get("kind", "success")][0]
        dash = " stroke-dasharray='6,5'" if edge.get("style") == "dashed" else ""
        out.append(f"<path d='{path}' fill='none' stroke='{color}' "
                   f"stroke-width='1.9' stroke-linejoin='round' opacity='0.9'{dash} "
                   f"marker-end='url(#arrow-{edge.get('kind', 'success')})'/>")
        label = edge.get("label") or ""
        if label:
            rect = _place_label(label, anchor, obstacles)
            obstacles.append(rect)
            x1, y1, x2, y2 = rect
            out.append(f"<rect x='{x1:g}' y='{y1:g}' width='{x2 - x1:g}' "
                       f"height='{y2 - y1:g}' rx='3' fill='#0d0d1a' opacity='0.95' "
                       f"stroke='{color}' stroke-opacity='0.45'/>")
            out.append(_text(_truncate_cells(label), (x1 + x2) / 2, y1 + 11.5,
                             text_anchor="middle", font_size=10, fill=color,
                             font_family="'Noto Sans CJK SC', sans-serif"))

    for node in visible:
        geo = layout["geo"].get(node["id"])
        if geo is not None:
            out.extend(_node_svg(geo))

    archived = len(nodes) - len(visible)
    milestones = sum(1 for n in visible if n["type"] == "milestone")
    footer = (f"rev {projection['revision']} · nodes {len(visible)} · "
              f"milestones {milestones} · edges {len(projection['edges'])} · "
              f"archived {archived}")
    out.append(_text(footer, MARGIN, height - 12, font_size=10, fill=MUTED_DIM,
                     font_family="'Noto Sans CJK SC', monospace"))

    counts = {status: 0 for status in STATUS_ORDER}
    for node in visible:
        counts[node["status"]] = counts.get(node["status"], 0) + 1
    cx = MARGIN
    for status in STATUS_ORDER:
        stroke, _fill, title_color = STATUS_STYLE[status]
        label = f"{LEGEND_ZH[status]} {counts[status]}"
        out.extend(_pill(label, cx, height - 46, stroke,
                         width=_pill_width(label, 6, 12), height=16, font_size=8,
                         text_color=title_color))
        cx += _pill_width(label, 6, 12) + 8
    out.append("</svg>")
    return "\n".join(out).encode("utf-8")


LEGEND_ZH = {
    "success": "成功",
    "fail": "失败/被拒",
    "partial": "部分成果",
    "running": "进行中",
    "ready": "准备开始",
    "abandoned": "已放弃",
}
