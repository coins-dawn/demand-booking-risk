#!/usr/bin/env python3
"""歩く道・自転車の道・バスの走る道の形と道のり → web/data/walk.json・bike.json・spots.json、bus.json に形を足す

    python3 scripts/build_walk.py      （build_base / build_rail / build_bus のあとに）

OSRM を 3 つ立てておく（作り方は README）。車 OSRM_URL（既定 :5055）・徒歩 OSRM_FOOT（:5056）・自転車 OSRM_BIKE（:5057）

walk.json = {"<から>|<まで>": [符号化した線, 道のり m]}  … 歩き（OSRM の徒歩）
  点の名前: s<かわまるの停留所>・h<病院>・r<駅の番号>・b<バス停の番号>・c<ポートの番号>・p<場所の番号>
  - s → h: 病院の最寄りの停留所 3 つまで（かわまるを降りてから病院まで）
  - s → r・r → h: 道のりで 2km 以内の駅
  - s → b・b → h: 系統ごとにいちばん近いバス停（道のりで 2km 以内）
  - s → c・c → h: いちばん近いシェアサイクルのポート 2 つ
  - h → p・s → p: 病院から歩いて 600m 以内の、時間をつぶせる場所（s は病院のいちばん近い停留所）
bike.json  = {"ports": [[名前, 緯度, 経度, station_id, 台数]], "ride": {"c<i>|c<j>": [線, 道のり m, 秒]}}（OSRM の自転車）
spots.json = [[種類, 種類の名前, グループ, 名前, 緯度, 経度, 営業時間], ...]（OpenStreetMap。寄り道提案ナビの kawagoe.json から）
  - h → p と、病院のいちばん近いかわまるの停留所 → p も歩く道を取る（早めの便で着いて、時間をつぶすとき）
"""
import json
import math
import os
import re
import urllib.request
from concurrent.futures import ThreadPoolExecutor

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
OUT = os.path.join(ROOT, "web", "data")
WORK = os.path.join(ROOT, "work")
TSUIN = os.path.join(ROOT, "..", "tsuin-demand", "web", "data")
CAR = os.environ.get("OSRM_URL", "http://localhost:5055")
FOOT = os.environ.get("OSRM_FOOT", "http://localhost:5056")
BIKE = os.environ.get("OSRM_BIKE", "http://localhost:5057")
GBFS = "https://api-public.odpt.org/api/v4/gbfs/hellocycling/station_information.json"
WALK_MAX = 2000      # 駅・バス停まで歩くのは道のりで 2km まで
SPOT_MAX = 600
# 通院の前に寄る場所としてありえないもの: お酒の店・焼肉、持ち帰りだけの店（寄り道提案ナビと同じ）
NO_SPOT = re.compile(r"居酒屋|酒場|酒蔵|串|焼鳥|やきとり|鳥良|鳥八|鳥貴族|バル|Bar|BAR|Pub|パブ|スナック|ワイン|Wine|三昧|和民|笑笑|白木屋|魚民|庄や|はなの舞|焼肉|ホルモン|牛角|安楽亭|パパん家|ほっともっと|オリジン|小僧寿し|からあげ|唐揚|銀だこ|京たこ|クレープ|サーティーワン")
NO_CUISINE = re.compile(r"izakaya|barbecue|bar|pub|yakitori|bento")


def hav(a, b):
    R = 6371000
    p1, p2 = math.radians(a[0]), math.radians(b[0])
    dp, dl = p2 - p1, math.radians(b[1] - a[1])
    return 2 * R * math.asin(math.sqrt(math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2))


def thin(pts, tol=6.0):
    """Ramer–Douglas–Peucker（m）。"""
    if len(pts) < 3:
        return pts
    k = math.cos(math.radians(pts[0][0])) * 111320
    xy = [(p[1] * k, p[0] * 110540) for p in pts]
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        a, b = stack.pop()
        (x1, y1), (x2, y2) = xy[a], xy[b]
        dx, dy = x2 - x1, y2 - y1
        L = math.hypot(dx, dy) or 1e-9
        best, bi = -1, -1
        for i in range(a + 1, b):
            d = abs(dy * xy[i][0] - dx * xy[i][1] + x2 * y1 - y2 * x1) / L
            if d > best:
                best, bi = d, i
        if best > tol:
            keep[bi] = True
            stack += [(a, bi), (bi, b)]
    return [p for p, k2 in zip(pts, keep) if k2]


def enc(pts):
    out, plat, plon = [], 0, 0
    for la, lo in pts:
        for v, prev in ((round(la * 1e5), plat), (round(lo * 1e5), plon)):
            d = v - prev
            d = ~(d << 1) if d < 0 else d << 1
            while d >= 0x20:
                out.append(chr((0x20 | (d & 0x1f)) + 63))
                d >>= 5
            out.append(chr(d + 63))
        plat, plon = round(la * 1e5), round(lo * 1e5)
    return "".join(out)


def route(base, prof, a, b):
    url = f"{base}/route/v1/{prof}/{a[1]},{a[0]};{b[1]},{b[0]}?overview=full&geometries=geojson"
    for _ in range(3):
        try:
            with urllib.request.urlopen(url, timeout=30) as r:
                j = json.load(r)
            if j.get("code") == "Ok":
                x = j["routes"][0]
                pts = [(c[1], c[0]) for c in x["geometry"]["coordinates"]]
                return enc(thin(pts)), round(x["distance"]), round(x["duration"])
        except OSError:
            pass
    return None


def many(base, prof, pairs):
    with ThreadPoolExecutor(8) as ex:
        return list(ex.map(lambda p: route(base, prof, p[0], p[1]), pairs))


def main():
    base = json.load(open(os.path.join(OUT, "base.json")))
    rail = json.load(open(os.path.join(OUT, "rail.json")))
    bus = json.load(open(os.path.join(OUT, "bus.json")))
    P = {}
    for s, (nm, la, lo) in base["stops"].items():
        P["s" + s] = (la, lo)
    for h in base["hosp"]:
        P["h" + h["id"]] = (h["lat"], h["lon"])
    for i, st in enumerate(rail["stations"]):
        P[f"r{i}"] = (st["lat"], st["lon"])
    for i, (nm, la, lo) in enumerate(bus["poles"]):
        P[f"b{i}"] = (la, lo)
    S = ["s" + s for s in base["stops"]]
    H = ["h" + h["id"] for h in base["hosp"]]

    want = set()
    # かわまるを降りてから病院まで
    for h in base["hosp"]:
        for s, _ in h["acc"][:3]:
            want.add(("s" + s, "h" + h["id"]))
    # 駅
    R = [f"r{i}" for i in range(len(rail["stations"]))]
    for a in S + H:
        for r in R:
            if hav(P[a], P[r]) <= WALK_MAX:
                want.add((a, r) if a[0] == "s" else (r, a))
    # バス停: 系統ごとにいちばん近いバス停
    for a in S + H:
        for pt in bus["patterns"]:
            best = min(pt["poles"], key=lambda i: hav(P[a], P[f"b{i}"]))
            if hav(P[a], P[f"b{best}"]) <= WALK_MAX:
                want.add((a, f"b{best}") if a[0] == "s" else (f"b{best}", a))
    # シェアサイクルのポート（HELLO CYCLING。台数の多さは見ない。いちばん近い 2 つ）
    os.makedirs(WORK, exist_ok=True)
    cache = os.path.join(WORK, "hello_station_information.json")
    if not os.path.exists(cache):
        urllib.request.urlretrieve(GBFS, cache)
    allst = json.load(open(cache))["data"]["stations"]
    lat0 = min(p[0] for p in P.values()) - 0.03
    lat1 = max(p[0] for p in P.values()) + 0.03
    lon0 = min(p[1] for p in P.values()) - 0.03
    lon1 = max(p[1] for p in P.values()) + 0.03
    ports = [s for s in allst if lat0 <= s["lat"] <= lat1 and lon0 <= s["lon"] <= lon1]
    near_port = {}
    for a in S + H:
        cand = sorted(range(len(ports)), key=lambda i: hav(P[a], (ports[i]["lat"], ports[i]["lon"])))[:2]
        near_port[a] = [i for i in cand if hav(P[a], (ports[i]["lat"], ports[i]["lon"])) <= WALK_MAX]
    used = sorted({i for v in near_port.values() for i in v})
    pix = {i: k for k, i in enumerate(used)}
    for k, i in enumerate(used):
        P[f"c{k}"] = (ports[i]["lat"], ports[i]["lon"])
    for a in S + H:
        for i in near_port[a]:
            c = f"c{pix[i]}"
            want.add((a, c) if a[0] == "s" else (c, a))
    # 時間をつぶせる場所
    spots_all = json.load(open(os.path.join(TSUIN, "kawagoe.json")))["spots"]
    spots, six = [], {}
    for hh in base["hosp"]:
        h = "h" + hh["id"]
        x = "s" + hh["acc"][0][0]
        for j, sp in enumerate(spots_all):
            if sp.get("kind") == "bench" or NO_SPOT.search(sp.get("name") or "") or NO_CUISINE.search(sp.get("cuisine") or ""):
                continue
            if hav(P[h], (sp["lat"], sp["lon"])) <= SPOT_MAX * 0.8:
                if j not in six:
                    six[j] = len(spots)
                    spots.append([sp["kind"], sp["label"], sp["group"], sp.get("name") or "", sp["lat"], sp["lon"], sp.get("hours") or ""])
                    P[f"p{six[j]}"] = (sp["lat"], sp["lon"])
                want.add((h, f"p{six[j]}"))
                want.add((x, f"p{six[j]}"))

    pairs = sorted(want)
    print("歩く道", len(pairs), "組をさがす", flush=True)
    res = many(FOOT, "foot", [(P[a], P[b]) for a, b in pairs])
    walk = {}
    for (a, b), r in zip(pairs, res):
        if not r:
            continue
        kinds = a[0] + b[0]
        if kinds in ("hp", "sp"):
            ok = r[1] <= SPOT_MAX * (1 if kinds == "hp" else 2)   # 時間をつぶせる場所
        elif kinds in ("sr", "rh", "sb", "bh"):
            ok = r[1] <= WALK_MAX            # 駅・バス停
        else:
            ok = True                        # かわまるを降りてから病院・ポート（いちばん近いもの）
        if ok:
            walk[f"{a}|{b}"] = [r[0], r[1]]
    with open(os.path.join(OUT, "walk.json"), "w") as f:
        json.dump(walk, f, separators=(",", ":"))
    print("歩く道", len(walk), "組", os.path.getsize(os.path.join(OUT, "walk.json")) // 1024, "KB", flush=True)

    # 自転車: 停留所の近くのポート → 病院の近くのポート
    bp = sorted({(f"c{pix[i]}", f"c{pix[j]}") for s in S for h in H for i in near_port[s][:1] for j in near_port[h][:1] if i != j})
    res = many(BIKE, "cycling", [(P[a], P[b]) for a, b in bp])
    ride = {f"{a}|{b}": list(r) for (a, b), r in zip(bp, res) if r}
    bike = {"ports": [[ports[i]["name"], ports[i]["lat"], ports[i]["lon"], ports[i]["station_id"], ports[i].get("capacity")] for i in used],
            "ride": ride}
    with open(os.path.join(OUT, "bike.json"), "w") as f:
        json.dump(bike, f, ensure_ascii=False, separators=(",", ":"))
    print("ポート", len(used), "自転車の道", len(ride), "組", os.path.getsize(os.path.join(OUT, "bike.json")) // 1024, "KB", flush=True)

    with open(os.path.join(OUT, "spots.json"), "w") as f:
        json.dump(spots, f, ensure_ascii=False, separators=(",", ":"))
    print("時間をつぶせる場所", len(spots), flush=True)

    # バスの走る道（停留所のあいだを OSRM の車で）
    segs = sorted({(a, b) for pt in bus["patterns"] for a, b in zip(pt["poles"], pt["poles"][1:])})
    res = many(CAR, "driving", [(P[f"b{a}"], P[f"b{b}"]) for a, b in segs])
    shape = {f"{a}|{b}": r[0] for (a, b), r in zip(segs, res) if r}
    bus["shape"] = shape
    with open(os.path.join(OUT, "bus.json"), "w") as f:
        json.dump(bus, f, ensure_ascii=False, separators=(",", ":"))
    print("バスの道", len(shape), "区間", os.path.getsize(os.path.join(OUT, "bus.json")) // 1024, "KB")


if __name__ == "__main__":
    main()
