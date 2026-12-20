#!/usr/bin/env python3
"""かわまる地区2 の土台のデータ → web/data/base.json と web/data/geom.json

    python3 scripts/build_base.py

入力（となりのリポジトリにある、作り済みのデータ）
- ../data-exploration/data/demand/kawagoe/          … かわまるの GTFS-Flex と乗降実績（ODPT、CC BY 4.0）
- ../tsuin-demand/web/data/kawagoe.json            … 運行の決まり・地区2 の停留所の順と車の所要時間（OSRM）
- ../tsuin-demand/web/data/med.json                … 病院・診療所（医療情報ネット）と、最寄りのかわまるの停留所までの歩く道のり
- ../tsuin-demand/web/data/area.json               … 地区の範囲
- ../tsuin-demand/web/data/geom_2.json             … 停留所のあいだの道路の形（OSRM の車）→ geom.json にそのまま写す

base.json
- service  : 運行の決まり（8:00〜18:00、休憩、定員、予約は 7 日前の 0 時から 30 分前まで）
- stops    : 地区2 の停留所 {id: [名前, 緯度, 経度]}
- order    : 停留所の順（drive の行と列）、drive: 車の所要時間（秒、OSRM、行×列を 1 列に）
- area     : 地区2 の範囲（GeoJSON の Polygon / MultiPolygon の座標）
- hosp     : 地区2 の病院・診療所（受付時間・休診・最寄りの停留所）
- hist     : 乗降実績を日ごとに [乗る停留所, 降りる停留所, 乗る時刻(秒), 降りる時刻(秒), 人数]（同じ行は 1 件・人数にまとめる）
- holidays : 祝日（2025〜2027）
"""
import csv
import json
import os
import shutil
from collections import Counter, defaultdict

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
REPOS = os.path.join(ROOT, "..")
DEM = os.path.join(REPOS, "data-exploration", "data", "demand", "kawagoe")
TSUIN = os.path.join(REPOS, "tsuin-demand", "web", "data")
OUT = os.path.join(ROOT, "web", "data")
G = "2"

HOLIDAYS = [
    # 2025
    "20250101", "20250113", "20250211", "20250223", "20250224", "20250320", "20250429", "20250503", "20250504", "20250505", "20250506",
    "20250721", "20250811", "20250915", "20250923", "20251013", "20251103", "20251123", "20251124",
    # 2026
    "20260101", "20260112", "20260211", "20260223", "20260320", "20260429", "20260503", "20260504", "20260505", "20260506",
    "20260720", "20260811", "20260921", "20260922", "20260923", "20261012", "20261103", "20261123",
    # 2027
    "20270101", "20270111", "20270211", "20270223", "20270321", "20270322", "20270429", "20270503", "20270504", "20270505",
    "20270719", "20270811", "20270920", "20270923", "20271011", "20271103", "20271123",
]


def sec(s):
    h, m, x = map(int, s.split(":"))
    return h * 3600 + m * 60 + x


def main():
    k = json.load(open(os.path.join(TSUIN, "kawagoe.json")))
    dist = k["districts"][G]
    order = dist["stops"]
    inside = set(order)
    stops = {s: [k["stops"][s]["name"], k["stops"][s]["lat"], k["stops"][s]["lon"]] for s in order}

    med = json.load(open(os.path.join(TSUIN, "med.json")))
    hosp = []
    for h in med["list"]:
        if h["g"] != G:
            continue
        acc = [[s, m] for s, m in h.get("acc", []) if s in inside]
        if not acc:
            continue
        x = {key: h[key] for key in ("id", "name", "kind", "addr", "lat", "lon", "hp", "ow", "wk", "hol", "other", "deps", "rc", "sh") if key in h}
        x["acc"] = acc
        hosp.append(x)

    area = None
    for f in json.load(open(os.path.join(TSUIN, "area.json")))["features"]:
        if f["properties"].get("g") == G:
            area = f["geometry"]

    rows = Counter()
    for r in csv.DictReader(open(os.path.join(DEM, "demand", "kawagoe_demand.txt"))):
        if r["route_id"] != G or r["pickup_stop_id"] not in inside or r["drop_off_stop_id"] not in inside:
            continue
        t0, t1 = sec(r["pickup_time"]), sec(r["drop_off_time"])
        if t1 < t0:
            continue
        rows[(r["pickup_date"], r["pickup_stop_id"], r["drop_off_stop_id"], t0, t1)] += 1
    days = defaultdict(list)
    for (d, p, q, t0, t1), n in rows.items():
        days[d].append([p, q, t0, t1, n])
    hist = [{"d": d, "r": sorted(v, key=lambda x: x[2])} for d, v in sorted(days.items())]

    sv = k["service"]
    base = {
        "built": __import__("datetime").date.today().isoformat(),
        "service": {"name": "かわまる", "district": "地区2", "open": sv["open"], "close": sv["close"], "breaks": sv["breaks"],
                    "cap": sv["cap"], "notice_min": 30, "start_day": 7, "closed": [["12-29", "01-03"]]},
        "stops": stops, "order": order, "drive": dist["drive"], "area": area,
        "hosp": hosp, "med_asof": med.get("asof"), "hist": {"from": hist[0]["d"], "to": hist[-1]["d"], "days": hist}, "holidays": HOLIDAYS,
    }
    os.makedirs(OUT, exist_ok=True)
    with open(os.path.join(OUT, "base.json"), "w") as f:
        json.dump(base, f, ensure_ascii=False, separators=(",", ":"))
    shutil.copy(os.path.join(TSUIN, f"geom_{G}.json"), os.path.join(OUT, "geom.json"))
    n = sum(len(x["r"]) for x in hist)
    print(f"停留所 {len(stops)}・病院 {len(hosp)}・実績 {len(hist)} 日 {n} 件（{hist[0]['d']}〜{hist[-1]['d']}）",
          os.path.getsize(os.path.join(OUT, "base.json")) // 1024, "KB")


if __name__ == "__main__":
    main()
