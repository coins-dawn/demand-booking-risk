#!/usr/bin/env python3.9
"""歩ける道のグラフ → web/data/foot.json（地図で置いた地点から、バス停・駅・停留所・ポートまでの道を、画面の中で計算するため）

    python3.9 scripts/build_foot.py     （osmium の Python 版が要る。build_base / build_rail / build_bus / build_walk のあとに）

OSM_PBF（既定 /var/tmp/osrm-foot/kawagoe.osm.pbf。OSRM の徒歩のグラフを作ったのと同じもの）から、
地区2 のまわり（停留所から 2km あまり）の歩ける道を取り出し、交差点と行き止まりだけを点にしたグラフにする。

foot.json = {
  "x", "y": 点の経度・緯度（1e-5 度、ひとつ前の点との差）
  "e":  [a, b, 長さ(dm), ...]（道。向きなし）
  "gn": 道ごとの、あいだの形の点の数。"gx", "gy": あいだの形の点（1e-5 度、ひとつ前の点との差。最初は a からの差）
  "t":  {"s<停留所>" | "r<駅>" | "b<バス停>" | "c<ポート>": [いちばん近い道, その道の a からの長さ(dm), 道までまっすぐの m]}
}
いちばん大きなつながりだけを残す（つながっていない小さな道に吸いつかないように）。
OpenStreetMap から作ったデータなので ODbL 1.0。
"""
import json
import math
import os
import collections

import numpy as np
import osmium

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
OUT = os.path.join(ROOT, "web", "data")
PBF = os.environ.get("OSM_PBF", "/var/tmp/osrm-foot/kawagoe.osm.pbf")
WALK = {"footway", "path", "pedestrian", "steps", "living_street", "residential", "service", "unclassified", "road", "track",
        "tertiary", "tertiary_link", "secondary", "secondary_link", "primary", "primary_link", "trunk", "trunk_link", "cycleway"}
PAD_LON, PAD_LAT = 0.03, 0.024   # 地区2 の停留所の外側に 2.5km あまり

base = json.load(open(os.path.join(OUT, "base.json")))
rail = json.load(open(os.path.join(OUT, "rail.json")))
bus = json.load(open(os.path.join(OUT, "bus.json")))
bike = json.load(open(os.path.join(OUT, "bike.json")))
lats = [s[1] for s in base["stops"].values()]
lons = [s[2] for s in base["stops"].values()]
BOX = (min(lons) - PAD_LON, min(lats) - PAD_LAT, max(lons) + PAD_LON, max(lats) + PAD_LAT)
KX = 111320 * math.cos(math.radians((BOX[1] + BOX[3]) / 2))
KY = 110540


class Ways(osmium.SimpleHandler):
    def __init__(self):
        super().__init__()
        self.ways = []

    def way(self, w):
        t = w.tags
        if t.get("highway") not in WALK:
            return
        if t.get("foot") == "no" or t.get("access") in ("private", "no"):
            return
        try:
            pts = [(n.ref, n.lon, n.lat) for n in w.nodes]
        except osmium.InvalidLocationError:
            return
        if any(BOX[0] <= x <= BOX[2] and BOX[1] <= y <= BOX[3] for _, x, y in pts):
            self.ways.append(pts)


h = Ways()
h.apply_file(PBF, locations=True)
use = collections.Counter()
for w in h.ways:
    for i, (r, _, _) in enumerate(w):
        use[r] += 2 if i in (0, len(w) - 1) else 1

# 交差点・行き止まりを点に、そのあいだを 1 本の道に
idx, coords, edges = {}, [], []
def nid(r, x, y):
    if r not in idx:
        idx[r] = len(coords)
        coords.append((x, y))
    return idx[r]
for w in h.ways:
    a, L, mid = nid(*w[0]), 0.0, []
    for i in range(1, len(w)):
        L += math.hypot((w[i][1] - w[i - 1][1]) * KX, (w[i][2] - w[i - 1][2]) * KY)
        if use[w[i][0]] > 1 or i == len(w) - 1:
            b = nid(*w[i])
            if a != b:
                edges.append((a, b, L, mid))
            a, L, mid = b, 0.0, []
        else:
            mid.append((w[i][1], w[i][2]))

# いちばん大きなつながり
parent = list(range(len(coords)))
def find(x):
    while parent[x] != x:
        parent[x] = parent[parent[x]]
        x = parent[x]
    return x
for a, b, _, _ in edges:
    ra, rb = find(a), find(b)
    if ra != rb:
        parent[ra] = rb
big = collections.Counter(find(i) for i in range(len(coords))).most_common(1)[0][0]
keep = [i for i in range(len(coords)) if find(i) == big]
renum = {o: n for n, o in enumerate(keep)}
coords = [coords[o] for o in keep]
edges = [(renum[a], renum[b], L, mid) for a, b, L, mid in edges if a in renum and b in renum]

# 停留所・駅・バス停・ポートを、いちばん近い道の上の点に（交差点だけに吸いつけると、長い道の途中のバス停が 100m 以上ずれる）
segs = []   # [道の番号, x0, y0, x1, y1, 道の始めからの m]
for k, (a, b, L, mid) in enumerate(edges):
    pts = [coords[a]] + mid + [coords[b]]
    cum = 0.0
    for i in range(len(pts) - 1):
        (x0, y0), (x1, y1) = pts[i], pts[i + 1]
        segs.append((k, x0, y0, x1, y1, cum))
        cum += math.hypot((x1 - x0) * KX, (y1 - y0) * KY)
S_ = np.array(segs)
SE, SX0, SY0, SX1, SY1, SC = (S_[:, i] for i in range(6))
DX, DY = (SX1 - SX0) * KX, (SY1 - SY0) * KY
LL = np.maximum(DX * DX + DY * DY, 1e-9)
def snap(lat, lon):
    px, py = (lon - SX0) * KX, (lat - SY0) * KY
    t = np.clip((px * DX + py * DY) / LL, 0, 1)
    d = (px - t * DX) ** 2 + (py - t * DY) ** 2
    i = int(d.argmin())
    k = int(SE[i])
    along = SC[i] + t[i] * math.sqrt(LL[i])
    return [k, round(min(along, edges[k][2]) * 10), round(math.sqrt(d[i]))]   # [道, 道の a からの dm, そこまでまっすぐの m]
targets = {}
for sid, s in base["stops"].items():
    targets["s" + sid] = snap(s[1], s[2])
for i, s in enumerate(rail["stations"]):
    targets[f"r{i}"] = snap(s["lat"], s["lon"])
for i, p in enumerate(bus["poles"]):
    targets[f"b{i}"] = snap(p[1], p[2])
for i, p in enumerate(bike["ports"]):
    targets[f"c{i}"] = snap(p[1], p[2])

# 書き出し（差で書いて小さくする）
q = lambda v: round(v * 1e5)
xs, ys, px, py = [], [], 0, 0
for x, y in coords:
    xs.append(q(x) - px); ys.append(q(y) - py); px, py = q(x), q(y)
e, gn, gx, gy = [], [], [], []
for a, b, L, mid in edges:
    e += [a, b, round(L * 10)]
    gn.append(len(mid))
    px, py = q(coords[a][0]), q(coords[a][1])
    for x, y in mid:
        gx.append(q(x) - px); gy.append(q(y) - py); px, py = q(x), q(y)
out = {"src": "© OpenStreetMap contributors (ODbL 1.0)", "x": xs, "y": ys, "e": e, "gn": gn, "gx": gx, "gy": gy, "t": targets}
path = os.path.join(OUT, "foot.json")
json.dump(out, open(path, "w"), separators=(",", ":"))
far = sorted(((v[2], k) for k, v in targets.items()), reverse=True)[:3]
print(f"点 {len(coords)}・道 {len(edges)}・形の点 {len(gx)}・{os.path.getsize(path) / 1e6:.2f}MB  いちばん道から遠い目的地: {far}")
