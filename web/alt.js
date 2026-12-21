// かわりの手段をさがす: 電車・路線バス・シェアサイクル（どれも前後は歩き）と、病院のまわりで時間をつぶす場所
//   どれも「T までに病院に着く、いちばん遅い出発」をさがす
//   歩く速さは時速 4km。駅・バス停まで歩くのは道のりで 2km まで（データを作るときに切っている）
(function (root) {
  const V = 4000 / 3600;                  // 歩く速さ（m/秒）
  const PLAT = 120, POLE = 60;            // 駅のホーム・バス停に着いておく余裕（秒）
  const RENT = 120, BACK = 120;           // シェアサイクルを借りる・返す（秒）
  const ws = (m) => Math.round(m / V);
  const H_ = (h) => h * 3600;
  const M_ = (a, b) => ({ min: a * 60, max: b * 60 });

  // 時間をつぶす場所の種類ごとに、ふつう開いている時間（OSM に営業時間があればそちら）と、そこで過ごして自然な長さ
  //   （寄り道提案ナビと同じ表。カフェに 5 分、コンビニに 50 分は不自然）
  const STAY = {
    cafe: { open: [H_(8), H_(20)], ...M_(30, 70) },
    fast_food: { open: [H_(7), H_(22)], ...M_(20, 55) },
    restaurant: { open: [H_(11), H_(21)], ...M_(30, 70), meal: true },
    supermarket: { open: [H_(9), H_(21)], ...M_(20, 55) },
    books: { open: [H_(10), H_(21)], ...M_(30, 70) },
    drug: { open: [H_(9), H_(21)], ...M_(10, 25) },
    post: { open: [H_(9), H_(17)], ...M_(5, 15), wk: true },
    bank: { open: [H_(9), H_(15)], ...M_(5, 20), wk: true },
    bakery: { open: [H_(8), H_(19)], ...M_(5, 15) },
    convenience: { open: [0, H_(24)], ...M_(5, 15) },
    library: { open: [H_(9), H_(19)], ...M_(30, 90) },
    community: { open: [H_(9), H_(21)], ...M_(30, 90) },
    park: { open: [H_(6), H_(18)], ...M_(20, 55) },
  };
  const DAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];
  // OSM の opening_hours（よくある書き方だけ）→ その日の [開く, 閉まる] の列。読めなければ null
  function openSpans(h, wd, hol) {
    if (!h) return null;
    if (h.trim() === "24/7") return [[0, H_(24)]];
    let out = null;
    for (const rule of h.split(";").map((x) => x.trim()).filter(Boolean)) {
      const m = rule.match(/^((?:(?:Mo|Tu|We|Th|Fr|Sa|Su|PH)(?:-(?:Mo|Tu|We|Th|Fr|Sa|Su))?,?)+)?\s*(.*)$/);
      if (!m) return null;
      if (m[1]) {
        const hit = m[1].split(",").filter(Boolean).some((tok) => {
          if (tok === "PH") return hol;
          const [a, b] = tok.split("-"), i = DAYS.indexOf(a), j = b ? DAYS.indexOf(b) : i, k = DAYS.indexOf(wd);
          return i <= j ? k >= i && k <= j : k >= i || k <= j;
        });
        if (!hit) continue;
      }
      if (/closed|off/.test(m[2])) { out = []; continue; }
      const tm = [...m[2].matchAll(/(\d\d):(\d\d)-(\d\d):(\d\d)/g)].map((x) => {
        const a = +x[1] * 3600 + +x[2] * 60; let b = +x[3] * 3600 + +x[4] * 60;
        if (b <= a) b += H_(24);
        return [a, b];
      });
      if (!tm.length) return null;
      out = tm;
    }
    return out;
  }

  class Alt {
    constructor({ base, rail, bus, bike, walk, spots }) {
      Object.assign(this, { base, rail, bus, bike, walk, spots });
      this.hosp = new Map(base.hosp.map((h) => [h.id, h]));
      // 電車: 駅から駅への 1 区間ずつ（出る時刻の遅い順）
      this.conns = {};
      for (const c of Object.keys(rail.trains)) {
        const L = [];
        rail.trains[c].forEach((tr, k) => { for (let i = 0; i + 1 < tr.s.length; i++) L.push([tr.s[i][2], tr.s[i + 1][1], tr.s[i][0], tr.s[i + 1][0], k, i]); });
        L.sort((a, b) => b[0] - a[0]);
        this.conns[c] = L;
      }
      this.foot = {};
      for (const [a, b, w] of rail.transfer.walk) { (this.foot[a] = this.foot[a] || []).push([b, w]); (this.foot[b] = this.foot[b] || []).push([a, w]); }
      // 歩いて行ける駅・バス停・ポート・場所: near[種類].get("s<停留所>" | "h<病院>") = [[番号, m], ...]
      this.near = { r: new Map(), b: new Map(), c: new Map(), p: new Map() };
      for (const [k, v] of Object.entries(walk)) {
        const [a, b] = k.split("|");
        const add = (who, kind, idx) => { const L = this.near[kind].get(who) || []; L.push([+idx, v[1]]); this.near[kind].set(who, L); };
        if ("rbc".includes(b[0]) && (a[0] === "s" || a[0] === "h")) add(a, b[0], b.slice(1));
        else if ("rbc".includes(a[0]) && b[0] === "h") add(b, a[0], a.slice(1));
        else if (b[0] === "p") add(a, "p", b.slice(1));
      }
      for (const m of Object.values(this.near)) for (const L of m.values()) L.sort((x, y) => x[1] - y[1]);
      this.tripsOf = {};
      for (const [c, L] of Object.entries(bus.trips)) {
        const by = {};
        for (const [k, times] of L) (by[k] = by[k] || []).push(times);
        this.tripsOf[c] = by;
      }
    }
    wm(a, b) { const w = this.walk[`${a}|${b}`]; return w ? w[1] : null; }
    // 地図で置いた地点（"x"）から歩いて行ける駅・バス停・ポート（画面の中で計算したもの）を入れる。near = {r: [[番号, m]], b: [...], c: [...]}
    setX(near) { for (const k of ["r", "b", "c"]) { const L = (near[k] || []).slice().sort((x, y) => x[1] - y[1]); if (L.length) this.near[k].set("x", L); else this.near[k].delete("x"); } }
    // その日の時刻表の種類（電車 W/H、バス W/S/H）
    static cal(wd, hol) { return { rail: hol || wd >= 5 ? "H" : "W", bus: hol || wd === 6 ? "H" : wd === 5 ? "S" : "W" }; }

    // いちばん近い駅・バス停・ポート（2km を超えるかどうかを出すため。まっすぐの距離）
    //   id: 病院・停留所の番号、または [緯度, 経度]（地図で置いた地点）
    nearestStation(id) {
      const H = this.hosp.get(id) || null, p = Array.isArray(id) ? id : H ? [H.lat, H.lon] : (() => { const s = this.base.stops[id]; return [s[1], s[2]]; })();
      let best = null;
      this.rail.stations.forEach((s, i) => { const d = hav(p, [s.lat, s.lon]); if (!best || d < best.d) best = { i, d }; });
      return best;
    }

    // ------------------------------------------------------------ 電車（駅まで歩き → 電車（乗り換えあり）→ 歩き）
    // 着く時刻の締め切りから逆にたどる（Connection Scan の逆向き）
    //   org: 出発の鍵（"s<停留所>" または地図で置いた地点 "x"）
    train(org, H, T, cal) {
      const fromO = this.near.r.get(org) || [], toH = this.near.r.get("h" + H) || [];
      if (!fromO.length || !toH.length) return { none: !fromO.length ? "from" : "to" };
      const n = this.rail.stations.length, SAME = this.rail.transfer.same;
      const Larr = new Array(n).fill(-Infinity), ptr = new Array(n).fill(null), exitWalk = new Array(n).fill(null);
      for (const [j, m] of toH) { Larr[j] = Math.max(Larr[j], T - ws(m)); exitWalk[j] = m; }
      const trains = this.rail.trains[cal], ok = new Map();
      for (const [td, ta, a, b, k, i] of this.conns[cal]) {
        if (td > T) continue;
        if (!ok.has(k)) { if (ta <= Larr[b]) ok.set(k, { b, ta, i: i + 1 }); else continue; }
        if (!ptr[a]) {
          ptr[a] = { k, i, td };
          Larr[a] = Math.max(Larr[a], td - SAME);
          for (const [a2, w] of this.foot[a] || []) Larr[a2] = Math.max(Larr[a2], td - w);
        }
      }
      let best = null;
      for (const [i, m] of fromO) {
        if (!ptr[i] || toH.some(([j]) => j === i)) continue;   // 家の近くの駅と病院の近くの駅が同じなら、電車は使わない
        const leave = ptr[i].td - PLAT - ws(m);
        if (!best || leave > best.leave || (leave === best.leave && m < best.m)) best = { i, m, leave };
      }
      if (!best) return { none: "time" };
      const steps = [{ type: "walk", from: org, to: "r" + best.i, m: best.m, t0: best.leave, t1: best.leave + ws(best.m) }];
      let a = best.i;
      for (let guard = 0; guard < 4; guard++) {
        const p = ptr[a], tr = trains[p.k], ex = ok.get(p.k);
        steps.push({ type: "train", k: p.k, line: tr.l, kind: tr.k, dest: tr.to, a, b: ex.b, t0: p.td, t1: ex.ta, cal });
        const b = ex.b, ta = ex.ta;
        if (exitWalk[b] != null && ta + ws(exitWalk[b]) <= T) {
          steps.push({ type: "walk", from: "r" + b, to: "h" + H, m: exitWalk[b], t0: ta, t1: ta + ws(exitWalk[b]) });
          return this.pack("train", steps, T);
        }
        if (ptr[b] && ptr[b].td >= ta + SAME) { steps.push({ type: "xfer", at: b, t0: ta, t1: ptr[b].td }); a = b; continue; }
        const f = (this.foot[b] || []).find(([a2, w]) => ptr[a2] && ptr[a2].td >= ta + w);
        if (!f) break;
        steps.push({ type: "xfer", at: b, to: f[0], t0: ta, t1: ptr[f[0]].td, walk: f[1] });
        a = f[0];
      }
      return { none: "time" };
    }

    // ------------------------------------------------------------ 路線バス（西武バス。乗り換えなし）
    busRoute(org, H, T, cal) {
      const fromO = new Map(this.near.b.get(org) || []), toH = new Map(this.near.b.get("h" + H) || []);
      if (!fromO.size || !toH.size) return { none: !fromO.size ? "from" : "to" };
      let best = null;
      this.bus.patterns.forEach((pt, k) => {
        const trips = (this.tripsOf[cal] || {})[k];
        if (!trips) return;
        for (let ia = 0; ia < pt.poles.length; ia++) {
          const ma = fromO.get(pt.poles[ia]);
          if (ma == null) continue;
          for (let ib = ia + 1; ib < pt.poles.length; ib++) {
            const mb = toH.get(pt.poles[ib]);
            if (mb == null || pt.poles[ib] === pt.poles[ia]) continue;
            for (const times of trips) {
              const t0 = times[ia], t1 = times[ib];
              if (t0 == null || t1 == null || t1 < t0 || t1 + ws(mb) > T) continue;
              const leave = t0 - POLE - ws(ma);
              if (!best || leave > best.leave || (leave === best.leave && ma + mb < best.ma + best.mb)) best = { k, ia, ib, t0, t1, ma, mb, leave };
            }
          }
        }
      });
      if (!best) return { none: "time" };
      const pt = this.bus.patterns[best.k], A = pt.poles[best.ia], B = pt.poles[best.ib];
      return this.pack("bus", [
        { type: "walk", from: org, to: "b" + A, m: best.ma, t0: best.leave, t1: best.leave + ws(best.ma) },
        { type: "bus", k: best.k, ia: best.ia, ib: best.ib, a: A, b: B, t0: best.t0, t1: best.t1, name: pt.name, dest: pt.to, stops: best.ib - best.ia },
        { type: "walk", from: "b" + B, to: "h" + H, m: best.mb, t0: best.t1, t1: best.t1 + ws(best.mb) },
      ], T);
    }

    // ------------------------------------------------------------ シェアサイクル（HELLO CYCLING。ポートからポートへ）
    cycle(org, H, T) {
      const A = this.near.c.get(org) || [], B = this.near.c.get("h" + H) || [];
      let best = null;
      for (const [a, ma] of A) for (const [b, mb] of B) {
        if (a === b) continue;
        const r = this.bike.ride[`c${a}|c${b}`];
        if (!r) continue;
        const tot = ws(ma) + RENT + r[2] + BACK + ws(mb);
        if (!best || tot < best.tot) best = { a, b, ma, mb, r, tot };
      }
      if (!best) return { none: A.length && B.length ? "same" : "port" };
      const t0 = T - best.tot;
      const t1 = t0 + ws(best.ma), t2 = t1 + RENT + best.r[2] + BACK;
      return this.pack("cycle", [
        { type: "walk", from: org, to: "c" + best.a, m: best.ma, t0, t1 },
        { type: "bike", a: best.a, b: best.b, m: best.r[1], t0: t1, t1: t2, ride: best.r[2] },
        { type: "walk", from: "c" + best.b, to: "h" + H, m: best.mb, t0: t2, t1: T },
      ], T);
    }

    // ------------------------------------------------------------ かわまる（いちばん近い停留所で降りて歩く）
    // solo: 1 人で乗ったときの、乗ってから降りるまで（乗せる時間＋走る時間）
    //   pre: 地図で置いた地点から乗るバス停まで歩く m（なければ null）
    demand(O, H, T, solo, pre) {
      const Hh = this.hosp.get(H), X = Hh.acc[0][0], m = this.wm("s" + X, "h" + H) ?? Hh.acc[0][1];
      const dl = T - ws(m), tp = dl - solo;
      const steps = [
        { type: "demand", a: O, b: X, t0: tp, t1: dl },
        { type: "walk", from: "s" + X, to: "h" + H, m, t0: dl, t1: T },
      ];
      if (pre != null) steps.unshift({ type: "walk", from: "x", to: "s" + O, m: pre, t0: tp - ws(pre), t1: tp });
      return this.pack("demand", steps, T);
    }
    // 病院のいちばん近い停留所で dl に降りて、appt までに病院へ。あいだの時間を過ごせる場所（種類ごとにいちばん近いもの）
    stays(H, dl, appt, wd, hol) {
      const Hh = this.hosp.get(H), X = Hh.acc[0][0];
      const out = new Map();
      for (const [j, m2] of this.near.p.get("h" + H) || []) {
        const sp = this.spots[j], kind = sp[0], R = STAY[kind];
        const m1 = this.wm("s" + X, "p" + j);
        if (!R || m1 == null) continue;
        if (R.wk && (hol || wd >= 5)) continue;
        const tA = dl + ws(m1), win = appt - ws(m2) - tA;
        if (win < R.min) continue;
        const spans = openSpans(sp[6], DAYS[wd], hol) || [R.open];
        const s0 = spans.find(([a, b]) => tA >= a && tA + R.min <= b);
        if (!s0) continue;
        if (R.meal && !((tA >= H_(11) && tA <= H_(13.5)) || tA >= H_(17))) continue;
        const stay = Math.min(win, R.max, s0[1] - tA);
        if (stay < R.min) continue;
        const cost = (win - stay) + ws(m1 + m2);   // 病院で待つ時間と歩く時間が短いものから
        const cur = out.get(kind);
        if (!cur || cost < cur.cost) out.set(kind, { j, kind, m1, m2, tA, stay, wait: win - stay, cost });
      }
      return [...out.values()].sort((a, b) => a.cost - b.cost);
    }

    pack(mode, steps, T) {
      const walkM = steps.reduce((s, x) => s + (x.type === "walk" ? x.m : 0) + (x.type === "xfer" && x.walk ? Math.round(x.walk * V) : 0), 0);
      return { mode, steps, leave: steps[0].t0, arrive: steps[steps.length - 1].t1, T, walkM,
        walkMax: Math.max(...steps.filter((x) => x.type === "walk").map((x) => x.m), 0) };
    }
  }
  function hav(a, b) {
    const R = 6371000, r = Math.PI / 180;
    const dl = (b[0] - a[0]) * r, dn = (b[1] - a[1]) * r;
    const h = Math.sin(dl / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dn / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  const api = { Alt, STAY, ws, V, hav };
  if (typeof module !== "undefined") module.exports = api; else root.AltPlan = api;
})(this);
