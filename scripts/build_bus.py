#!/usr/bin/env python3
"""路線バス（西武バス）のデータを作る → web/data/bus.json

    python3 scripts/build_bus.py

- 停留所・系統・時刻表: ODPT の odpt:BusstopPole / odpt:BusroutePattern / odpt:BusTimetable
  （公開のデータ。アクセストークン ODPT_ACCESS_TOKEN が要る。ワークスペースの .env か環境変数から読む）。
  取ったものは work/seibu.json に置いて使い回す（取り直すときは消す）
- かわまる地区2 の停留所・病院から 2km 以内の停留所だけを残し、そこを 2 つ以上通る系統の便を残す
- 東武バスは座標が無いので、いまは入れていない。イーグルバスは ODPT に無い

bus.json
- poles    : [[名前, 緯度, 経度], ...]
- patterns : [{"name": 系統, "to": 行き先, "poles": [停留所の番号, ...]}, ...]
- trips    : {"W"|"S"|"H": [[系統の番号, [その停留所を出る時刻(秒), ...]], ...]}（平日・土曜・休日）
"""
import json
import math
import os
import time
import urllib.error
import urllib.parse
import urllib.request

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
WORK = os.path.join(ROOT, "work")
OUT = os.path.join(ROOT, "web", "data")
API = "https://api.odpt.org/api/v4"
NEAR = 2000


def token():
    t = os.environ.get("ODPT_ACCESS_TOKEN")
    if t:
        return t
    for p in (os.path.join(ROOT, ".env"), os.path.join(ROOT, "..", "..", ".env")):
        if os.path.exists(p):
            for line in open(p):
                if line.startswith("ODPT_ACCESS_TOKEN="):
                    return line.split("=", 1)[1].strip()
    raise SystemExit("ODPT_ACCESS_TOKEN がない")


def get(typ, **q):
    q["acl:consumerKey"] = token()
    url = f"{API}/{typ}?" + urllib.parse.urlencode(q)
    for k in range(6):
        try:
            with urllib.request.urlopen(url, timeout=300) as r:
                time.sleep(0.6)
                return json.load(r)
        except urllib.error.HTTPError as e:
            if e.code == 429:   # 呼びすぎ。待って取り直す
                time.sleep(10 * (k + 1))
                continue
            raise
    raise SystemExit("ODPT が 429 を返し続けた")


def fetch():
    cache = os.path.join(WORK, "seibu.json")
    if os.path.exists(cache):
        return json.load(open(cache))
    poles = {}
    for la in (35.86, 35.90, 35.94):
        for lo in (139.40, 139.45, 139.50, 139.55):
            for p in get("places/odpt:BusstopPole", lat=la, lon=lo, radius=4000):
                poles[p["owl:sameAs"]] = p
    pats = sorted({rp for p in poles.values() for rp in (p.get("odpt:busroutePattern") or []) if "SeibuBus" in rp})
    P, T = {}, {}
    for rp in pats:
        r = get("odpt:BusroutePattern", **{"owl:sameAs": rp})
        if r:
            P[rp] = r[0]
        tt = get("odpt:BusTimetable", **{"odpt:busroutePattern": rp})
        T[rp] = [{"cal": t.get("odpt:calendar"),
                  "obj": [(o.get("odpt:busstopPole"), o.get("odpt:departureTime") or o.get("odpt:arrivalTime"))
                          for o in t["odpt:busTimetableObject"]]} for t in tt]
    out = {"poles": poles, "patterns": P, "tt": T}
    os.makedirs(WORK, exist_ok=True)
    json.dump(out, open(cache, "w"), ensure_ascii=False)
    return out


def hav(a, b, c, d):
    R = 6371000
    p1, p2 = math.radians(a), math.radians(c)
    dp, dl = p2 - p1, math.radians(d - b)
    return 2 * R * math.asin(math.sqrt(math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2))


def sec(s):
    h, m = map(int, s.split(":"))
    return h * 3600 + m * 60


def cal_kind(c):
    c = c or ""
    return "W" if c.endswith("Weekday") else "S" if c.endswith("Saturday") else "H" if c.endswith("Holiday") else None


def main():
    sb = fetch()
    base = json.load(open(os.path.join(OUT, "base.json")))
    pts = [(v[1], v[2]) for v in base["stops"].values()] + [(h["lat"], h["lon"]) for h in base["hosp"]]
    keep = {}
    for pid, p in sb["poles"].items():
        la, lo = p.get("geo:lat"), p.get("geo:long")
        if la is not None and any(hav(la, lo, a, b) <= NEAR for a, b in pts):
            keep[pid] = p
    ids = sorted(keep, key=lambda k: (keep[k]["dc:title"], k))
    ix = {k: i for i, k in enumerate(ids)}
    poles = [[keep[k]["dc:title"], round(keep[k]["geo:lat"], 6), round(keep[k]["geo:long"], 6)] for k in ids]
    patterns, trips = [], {"W": [], "S": [], "H": []}
    for rp, P in sorted(sb["patterns"].items()):
        order = [o["odpt:busstopPole"] for o in sorted(P["odpt:busstopPoleOrder"], key=lambda o: o["odpt:index"])]
        sub = [i for i, o in enumerate(order) if o in ix]
        if len(sub) < 2:
            continue
        note = (P.get("odpt:note") or "").split(":")
        name = note[0] or P.get("dc:title") or ""
        k = len(patterns)
        patterns.append({"name": name, "title": P.get("dc:title") or "", "to": keep.get(order[-1], {}).get("dc:title") or
                         sb["poles"].get(order[-1], {}).get("dc:title", ""), "poles": [ix[order[i]] for i in sub]})
        for t in sb["tt"].get(rp, []):
            c = cal_kind(t["cal"])
            if not c:
                continue
            tm = {}
            for pole, hhmm in t["obj"]:
                if pole in ix and hhmm and pole not in tm:
                    tm[pole] = sec(hhmm)
            times = [tm.get(order[i]) for i in sub]
            if sum(x is not None for x in times) < 2:
                continue
            if max(x for x in times if x is not None) < 7 * 3600 or min(x for x in times if x is not None) > 19 * 3600:
                continue
            trips[c].append([k, times])
    out = {"operator": "西武バス", "asof": max(p.get("dc:date", "") for p in sb["patterns"].values())[:10],
           "poles": poles, "patterns": patterns, "trips": trips}
    with open(os.path.join(OUT, "bus.json"), "w") as f:
        json.dump(out, f, ensure_ascii=False, separators=(",", ":"))
    print(f"停留所 {len(poles)}・系統 {len(patterns)}・便 " + "・".join(f"{c} {len(v)}" for c, v in trips.items()),
          os.path.getsize(os.path.join(OUT, "bus.json")) // 1024, "KB")


if __name__ == "__main__":
    main()
