#!/usr/bin/env python3
"""住所の点 → web/data/addr.json（地図で置いた地点に、いちばん近い番地の住所を付けるため）

    python3 scripts/build_addr.py     （build_base のあとに）

「街区レベル位置参照情報 国土交通省」（2025年版、川越市 11201）の代表点のうち、地区2 のまわりにあるものを使う。
zip は ISJ_DIR（既定 /var/tmp/isj）に置く。無ければ取ってくる。

addr.json = {
  "n": ["大字寺尾", ...]（大字・丁目名）
  "x", "y": 経度・緯度（1e-5 度、ひとつ前の点との差）
  "i": 大字・丁目名の番号
  "c": 街区符号・地番（文字列）
  "h": 住居表示なら 1（「〇番」と読む）
  "src": 出典
}
"""
import csv
import io
import json
import os
import urllib.request
import zipfile

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
OUT = os.path.join(ROOT, "web", "data")
ISJ_DIR = os.environ.get("ISJ_DIR", "/var/tmp/isj")
VER = "24.0a"
URL = f"https://nlftp.mlit.go.jp/isj/dls/data/{VER}/11201-{VER}.zip"
PAD = 0.004   # 地区2 の外側に 400m ほど


def load_rows():
    os.makedirs(ISJ_DIR, exist_ok=True)
    path = os.path.join(ISJ_DIR, f"11201-{VER}.zip")
    if not os.path.exists(path):
        urllib.request.urlretrieve(URL, path)
    with zipfile.ZipFile(path) as z:
        name = next(n for n in z.namelist() if n.endswith(".csv"))
        return list(csv.DictReader(io.TextIOWrapper(z.open(name), encoding="cp932")))


def main():
    base = json.load(open(os.path.join(OUT, "base.json")))
    ring = base["area"]["coordinates"][0]
    x0, x1 = min(p[0] for p in ring) - PAD, max(p[0] for p in ring) + PAD
    y0, y1 = min(p[1] for p in ring) - PAD, max(p[1] for p in ring) + PAD

    pts = {}
    for r in load_rows():
        if r["代表フラグ"] != "1" or r["更新前履歴フラグ"] == "1":
            continue
        lon, lat = float(r["経度"]), float(r["緯度"])
        if not (x0 <= lon <= x1 and y0 <= lat <= y1):
            continue
        key = (round(lon * 1e5), round(lat * 1e5))
        name = r["大字・丁目名"] + r["小字・通称名"]
        code = r["街区符号・地番"]
        old = pts.get(key)
        # 同じ点に地番がいくつも重なるときは、数の小さいほうを残す
        if old is None or (old[0] == name and _num(code) < _num(old[1])):
            pts[key] = (name, code, 1 if r["住居表示フラグ"] == "1" else 0)

    names = sorted({v[0] for v in pts.values()})
    ix = {n: i for i, n in enumerate(names)}
    keys = sorted(pts, key=lambda k: (k[1], k[0]))
    xs, ys, px, py = [], [], 0, 0
    for k in keys:
        xs.append(k[0] - px); ys.append(k[1] - py); px, py = k
    out = {
        "n": names,
        "x": xs, "y": ys,
        "i": [ix[pts[k][0]] for k in keys],
        "c": [pts[k][1] for k in keys],
        "h": [pts[k][2] for k in keys],
        "src": f"街区レベル位置参照情報 国土交通省（2025年版 11201-{VER}.zip を加工）",
    }
    with open(os.path.join(OUT, "addr.json"), "w") as f:
        json.dump(out, f, ensure_ascii=False, separators=(",", ":"))
    print(len(keys), "points,", len(names), "names,", os.path.getsize(os.path.join(OUT, "addr.json")), "bytes")


def _num(s):
    try:
        return int(s.split("-")[0])
    except ValueError:
        return 1 << 30


if __name__ == "__main__":
    main()
