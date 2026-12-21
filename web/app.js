// 画面: 左のペイン＝1. 出発・目的地 → 2. 日時（予約の取れない率のカレンダー）→ 3. 通院経路（かわまる・かわりの手段）、右＝地図
// かわまるの地区2 だけ。行き（家の近くのバス停 → 病院）だけを扱う
const { Alt, ws } = AltPlan;

const $ = (id) => document.getElementById(id);
// 公開のたびに変わる版（index.html の app.js?v=… と同じ）。Worker とその中の engine.js にも付ける
const VER = new URL(document.currentScript.src).search;
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const fmt = (t) => `${Math.floor(t / 3600)}:${String(Math.floor(t / 60) % 60).padStart(2, "0")}`;
const mins = (sec) => Math.max(0, Math.round(sec / 60));
const dur = (sec) => { const m = mins(sec); return m >= 60 ? `${Math.floor(m / 60)}時間${m % 60 ? (m % 60) + "分" : ""}` : `${m}分`; };
const km = (m) => m >= 1000 ? `${(m / 1000).toFixed(1)}km` : `${Math.round(m / 10) * 10}m`;
const pct = (v) => `${Math.round(v * 100)}%`;
const WD = "月火水木金土日";
const ME = "#f76707";
const STOP_C = "#0c8599";   // かわまるの地区2 の色（寄り道提案ナビと同じ）
const MODE = {
  demand: { c: ME, ic: "van", t: "かわまる" },
  train: { c: "#1f4e9e", ic: "train", t: "電車" },
  bus: { c: "#5f3dc4", ic: "bus", t: "路線バス" },
  cycle: { c: "#d6336c", ic: "bicycle", t: "シェアサイクル" },
  early: { c: ME, ic: "clock-check-outline", t: "早めの便" },
  walk: { c: "#495057", ic: "walk", t: "歩く" },
};
// 取れない率の 5 段階
const LV = [
  { t: "取りやすい", c: "#fff4e6", ink: "#8a5a00", max: 0.15 },
  { t: "ふつう", c: "#ffd8a8", ink: "#8a4b00", max: 0.30 },
  { t: "取りにくい", c: "#ffa94d", ink: "#6b2c00", max: 0.50 },
  { t: "とても取りにくい", c: "#e8590c", ink: "#fff", max: 0.70 },
  { t: "ほぼ取れない", c: "#9c3405", ink: "#fff", max: 9 },
];
const level = (v) => LV.findIndex((x) => v < x.max);
// 到着の時刻（8:30〜17:30 の 30 分ごと）
const SLOTS = [];
for (let t = 8.5 * 3600; t <= 17.5 * 3600; t += 1800) SLOTS.push(t);
// 日の特徴の効き目（取れない率のポイント。かわまる 3 地区・平日の実績から重回帰で求めたもの）
const EFFECT = { pension: 0.051, mstart: -0.040, rain: -0.056 };
const KIND_ICON = { cafe: "coffee", fast_food: "hamburger", restaurant: "silverware-fork-knife", supermarket: "cart",
  convenience: "store-24-hour", drug: "pill", post: "email", bank: "bank", books: "book-open-variant", bakery: "bread-slice",
  park: "tree", community: "account-group", library: "library" };
const GROUP_COLOR = { rest: "#a0522d", errand: "#2b8a3e", sit: "#1971c2" };

// O: 乗るかわまるのバス停。useX なら出発は地図で置いた地点 pt（[経度, 緯度]）で、O はそこから歩いていちばん近いバス停（xm m）
const S = { O: "", H: "", pt: null, useX: false, xm: 0, xl: {}, date: null, T: null, pair: null, agg: null, wx: new Map(), wxAsof: {}, sel: "demand", tab: null, stay: 0, res: null };
let alt, map, popup, worker;

// ------------------------------------------------------------------ 日付
const today = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate()); };
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const dkey = (d) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
const parse = (k) => new Date(+k.slice(0, 4), +k.slice(4, 6) - 1, +k.slice(6, 8));
const wdOf = (d) => (d.getDay() + 6) % 7;
let HOL = new Set();
const isHol = (d) => HOL.has(dkey(d));
const yearEnd = (d) => (d.getMonth() === 11 && d.getDate() >= 29) || (d.getMonth() === 0 && d.getDate() <= 3);
const isOff = (d) => wdOf(d) >= 5 || isHol(d) || yearEnd(d);
const md = (d) => `${d.getMonth() + 1}/${d.getDate()}（${WD[wdOf(d)]}${isHol(d) ? "・祝" : ""}）`;
// 年金の支給日: 偶数月の 15 日（休みなら、その前の平日）
function pension(d) {
  if (d.getMonth() % 2 === 0) return false;
  let t = new Date(d.getFullYear(), d.getMonth(), 15);
  while (isOff(t)) t = addDays(t, -1);
  return dkey(t) === dkey(d);
}
const weekday = (d) => wdOf(d) < 5 && !isHol(d);

// ------------------------------------------------------------------ 病院の休診・受付時間（医療情報ネット）
const hospOf = (id) => alt.hosp.get(id);
const hm = (s) => { const [h, m] = s.split(":").map(Number); return h * 3600 + m * 60; };
function hospDay(H, d) {
  const w = wdOf(d), nth = Math.ceil(d.getDate() / 7), hol = isHol(d), key = hol ? "祝" : WD[w];
  const spans = (H.rc[key] || H.sh[key] || []).map(([a, b]) => [hm(a), hm(b)]);
  let closed = hol ? H.hol === "0" || !spans.length : (H.ow[w] === "0" || H.wk[(nth - 1) * 7 + w] === "0" || !spans.length);
  if (yearEnd(d) && /年末年始/.test(H.other || "")) closed = true;
  return { closed, spans };
}
// その日のようす: 運休（かわまる）／休診（病院）／過ぎた日
function dayState(d) {
  if (d < today()) return "past";
  if (yearEnd(d)) return "stop";
  if (S.H && hospDay(hospOf(S.H), d).closed) return "shut";
  return "ok";
}
// 受付の時間の 30 分前から、受付が終わるまでに着く時刻だけを選べる
function slotOk(d, si) {
  const x = S.H ? hospDay(hospOf(S.H), d) : { spans: [] };
  if (!x.spans.length) return true;
  return x.spans.some(([a, b]) => SLOTS[si] >= a - 1800 && SLOTS[si] <= b);
}

// ------------------------------------------------------------------ 取れない率（実績の日ごとの 0/1 を、曜日・月・日の特徴でまとめる）
function aggregate(fails) {
  const days = S.base.hist.days, n = days.length, ns = SLOTS.length;
  const info = days.map((x) => {
    const d = parse(x.d), hol = HOL.has(x.d);
    return { w: hol ? 6 : wdOf(d), m: d.getMonth(), plain: !(weekday(d) && (pension(d) || d.getDate() <= 3)) };
  });
  const sum = Array.from({ length: 7 }, () => new Float64Array(ns)), cnt = Array.from({ length: 7 }, () => new Float64Array(ns));
  for (let si = 0; si < ns; si++) for (let di = 0; di < n; di++) {
    const v = fails[si * n + di];
    if (v === 255) continue;
    sum[info[di].w][si] += v; cnt[info[di].w][si]++;
  }
  const base = sum.map((r, w) => Array.from(r, (s, si) => cnt[w][si] ? s / cnt[w][si] : null));
  // 月の傾向: 同じ曜日・同じ時刻の平均からのずれを、その月の日（年金の支給日・月初を除く）で平均
  const ms = new Float64Array(12), mc = new Float64Array(12), mdays = Array.from({ length: 12 }, () => new Set());
  for (let si = 0; si < ns; si++) for (let di = 0; di < n; di++) {
    const v = fails[si * n + di], o = info[di];
    if (v === 255 || !o.plain || base[o.w][si] == null) continue;
    ms[o.m] += v - base[o.w][si]; mc[o.m]++; mdays[o.m].add(di);
  }
  const month = Array.from(ms, (s, m) => mc[m] ? s / mc[m] : 0);
  const nday = base.map((r, w) => cnt[w][SLOTS.indexOf(10 * 3600)]);
  return { base, month, nday, mdays: mdays.map((s) => s.size) };
}
// その日・その時刻の取れない率と、効いている特徴
function predict(d, si) {
  const A = S.agg;
  if (!A) return null;
  const hol = isHol(d), w = hol ? 6 : wdOf(d);
  let v = A.base[w][si];
  if (v == null) return null;
  const f = [];
  const ma = A.month[d.getMonth()] || 0;
  v += ma;
  if (Math.abs(ma) >= 0.02) f.push({ t: `${d.getMonth() + 1}月の傾向`, v: ma, ic: "calendar-month-outline" });
  if (weekday(d) && pension(d)) { v += EFFECT.pension; f.push({ t: "年金支給日", v: EFFECT.pension, ic: "bank" }); }
  if (weekday(d) && d.getDate() <= 3) { v += EFFECT.mstart; f.push({ t: "月初", v: EFFECT.mstart, ic: "calendar-month-outline" }); }
  const wx = S.wx.get(dkey(d));
  if (wx && wx.p > 0) {
    v += EFFECT.rain * wx.p;
    if (wx.p >= 0.3) f.push({ t: `雨の予報 ${pct(wx.p)}`, v: EFFECT.rain * wx.p, ic: "weather-rainy" });
  }
  return { v: Math.min(0.99, Math.max(0, v)), f };
}
// その日の取れない率（到着時刻を選んでいればその時刻、でなければ受付の時間の平均）
function dayValue(d) {
  if (S.T != null) { const p = predict(d, SLOTS.indexOf(S.T)); return p && p.v; }
  const vs = SLOTS.map((_, si) => slotOk(d, si) ? predict(d, si) : null).filter(Boolean).map((p) => p.v);
  return vs.length ? vs.reduce((a, b) => a + b, 0) / vs.length : null;
}

// ------------------------------------------------------------------ 天気予報（昼 9〜15 時の雨）
//   今日から 7 日先までは気象庁（埼玉県南部の降水確率）、その先は Open-Meteo（GFS アンサンブル 31 通りで、昼に 3mm 以上降る割合）
async function loadWeather() {
  const t0 = today(), lim = dkey(addDays(t0, 7));
  const get = (u) => fetch(u).then((r) => r.ok ? r.json() : null).catch(() => null);
  const [jma, ens] = await Promise.all([
    get("https://www.jma.go.jp/bosai/forecast/data/forecast/110000.json"),
    get("https://ensemble-api.open-meteo.com/v1/ensemble?latitude=35.89&longitude=139.50&hourly=precipitation&models=gfs_seamless&forecast_days=35&timezone=Asia%2FTokyo"),
  ]);
  const P = new Map();
  if (jma) {
    try {
      const k = (s) => s.slice(0, 10).replace(/-/g, "");
      const ts = jma[0].timeSeries.find((x) => x.areas[0].pops);
      const a = ts.areas.find((x) => x.area.code === "110010") || ts.areas[0];
      ts.timeDefines.forEach((t, i) => {
        const h = +t.slice(11, 13), p = a.pops[i];
        if ((h === 6 || h === 12) && p !== "") { const o = P.get(k(t)) || { p: 0, src: "jma" }; o.p = Math.max(o.p, +p / 100); P.set(k(t), o); }
      });
      const wk = jma[1].timeSeries[0];
      wk.timeDefines.forEach((t, i) => { const p = wk.areas[0].pops[i]; if (p !== "" && !P.has(k(t))) P.set(k(t), { p: +p / 100, src: "jma" }); });
      S.wxAsof.jma = jma[0].reportDatetime;
    } catch (e) { console.warn("気象庁の予報を読めない", e); }
  }
  if (ens) {
    const h = ens.hourly, keys = Object.keys(h).filter((x) => x.startsWith("precipitation"));
    const by = new Map();
    h.time.forEach((t, i) => {
      const hr = +t.slice(11, 13);
      if (hr < 10 || hr > 15) return;   // 1 時間前からの量。10〜15 時の値で 9〜15 時
      const d = t.slice(0, 10).replace(/-/g, "");
      const o = by.get(d) || keys.map(() => ({ s: 0, n: 0 }));
      keys.forEach((kk, j) => { const v = h[kk][i]; if (v != null) { o[j].s += v; o[j].n++; } });
      by.set(d, o);
    });
    for (const [d, o] of by) {
      if (d <= lim && P.has(d)) continue;
      const ok = o.filter((x) => x.n >= 6);
      if (ok.length) P.set(d, { p: ok.filter((x) => x.s >= 3).length / ok.length, src: "om" });
    }
    S.wxAsof.om = true;
  }
  for (const [d, o] of P) if (d > lim && o.src === "jma") P.delete(d);
  S.wx = P;
}

// ------------------------------------------------------------------ 取れない率の計算（Web Worker）
const pairKey = () => `${S.O}>${S.H}`;
function computeRisk() {
  const H = hospOf(S.H), X = H.acc[0][0], m = alt.wm("s" + X, "h" + S.H) ?? H.acc[0][1];
  const key = pairKey();
  if (S.pair && S.pair.key === key) return Promise.resolve(S.pair);
  S.agg = null;
  return new Promise((res) => {
    const id = Math.random();
    $("calc").hidden = false; $("calc-t").textContent = "取れない率を計算中";
    worker.onmessage = (e) => {
      const x = e.data;
      if (x.id !== id) return;
      if (x.type === "progress") $("calc-t").textContent = `取れない率を計算中 ${Math.round(x.done / x.of * 100)}%`;
      if (x.type === "result") {
        $("calc").hidden = true;
        S.pair = { key, solo: x.solo, X, walk: m };
        S.agg = aggregate(x.fails);
        res(S.pair);
      }
    };
    worker.postMessage({ id, p: S.O, q: X, walk: ws(m), slots: SLOTS });
  });
}

// ------------------------------------------------------------------ 1. 出発・目的地
const stopName = (id) => (S.base.stops[id] || [id])[0];
function fillForm() {
  const stops = Object.keys(S.base.stops).sort((a, b) => stopName(a).localeCompare(stopName(b), "ja"));
  $("from").innerHTML = `<option value="">バス停をえらぶ</option>` + (S.pt ? `<option value="x">${esc(S.ptName)}</option>` : "") +
    `<optgroup label="かわまるのバス停">` + stops.map((s) => `<option value="${s}">${esc(stopName(s))}</option>`).join("") + `</optgroup>`;
  const hs = S.base.hosp.slice().sort((a, b) => a.name.replace(/^医療法人\S*\s+/, "").localeCompare(b.name.replace(/^医療法人\S*\s+/, ""), "ja"));
  $("to").innerHTML = `<option value="">病院・診療所をえらぶ</option>` + hs.map((h) => `<option value="${h.id}">${esc(h.name)}</option>`).join("");
  syncForm();
}
function syncForm() {
  $("from").value = S.useX ? "x" : S.O; $("to").value = S.H;
  $("from").classList.toggle("empty", !S.O); $("to").classList.toggle("empty", !S.H);
  $("go1").disabled = !(S.O && S.H);
  const same = S.O && S.H && hospOf(S.H).acc[0][0] === S.O;
  $("go1").disabled = !(S.O && S.H) || same;
}
function setO(id) {
  if (id === "x") { if (!S.pt || !computeX()) return syncForm(); }
  else { S.O = id; S.useX = false; }
  reset();
}
// ------------------------------------------------------------------ 地図で置いた地点（出発）
const PT_KIND = "地図で選んだ地点";
// 住所: 位置参照情報（街区レベル）の、いちばん近い番地の代表点。250m より遠ければ大字・丁目名だけ
function addrOf(lon, lat) {
  const A = S.addr;
  if (!A) return PT_KIND;
  const kx = Math.cos(lat * Math.PI / 180);
  let best = -1, bd = Infinity;
  for (let i = 0; i < A.lon.length; i++) {
    const dx = (A.lon[i] - lon) * kx, dy = A.lat[i] - lat, d = dx * dx + dy * dy;
    if (d < bd) { bd = d; best = i; }
  }
  const m = Math.sqrt(bd) * 111320, name = A.n[A.i[best]];
  return "川越市" + name + (m <= 250 ? A.c[best] + (A.h[best] ? "番" : "") : "") + "付近";
}
const okey = () => S.useX ? "x" : "s" + S.O;          // かわりの手段の出発の鍵
const dmRoute = (T, solo) => alt.demand(S.O, S.H, T, solo, S.useX ? S.xm : null);   // かわまる（地点からなら、乗るバス停まで歩く）
function inArea(lon, lat) {
  const g = S.base.area, rings = g.type === "Polygon" ? [g.coordinates] : g.coordinates;
  return rings.some((poly) => {
    let c = false;
    for (const ring of poly) for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i], [xj, yj] = ring[j];
      if ((yi > lat) !== (yj > lat) && lon < (xj - xi) * (lat - yi) / (yj - yi) + xi) c = !c;
    }
    return c;
  });
}
// 地点から歩く道を計算して、乗るバス停（歩いていちばん近い）と、歩いて行ける駅・バス停・ポートを決める
function computeX() {
  const X = S.pt && nearOf(S.pt);
  if (!X) return false;
  alt.setX(X.near);
  Object.assign(S, { O: X.O, xm: X.xm, xl: X.xl, useX: true });
  return true;
}
function nearOf(p) {
  if (!S.foot) return null;
  const R = S.foot.from(p[0], p[1], 2600);
  if (!R) return null;
  let best = null;
  for (const id of Object.keys(S.base.stops)) { const r = R.to("s" + id, pos("s" + id)); if (r && (!best || r.m < best.r.m)) best = { id, r }; }
  if (!best) return null;
  const near = { r: [], b: [], c: [] }, xl = { ["s" + best.id]: best.r };
  S.rail.stations.forEach((_, i) => { const r = R.to("r" + i, pos("r" + i)); if (r && r.m <= 2000) { near.r.push([i, Math.round(r.m)]); xl["r" + i] = r; } });
  // 路線バス: 系統ごとに、いちばん近いバス停（2km 以内）
  const pm = new Map();
  S.bus.poles.forEach((_, i) => { const r = R.to("b" + i, pos("b" + i)); if (r && r.m <= 2000) pm.set(i, r); });
  const pick = new Set();
  for (const pt of S.bus.patterns) { let b = null; for (const i of pt.poles) { const r = pm.get(i); if (r && (!b || r.m < b.m)) b = { i, m: r.m }; } if (b) pick.add(b.i); }
  for (const i of pick) { near.b.push([i, Math.round(pm.get(i).m)]); xl["b" + i] = pm.get(i); }
  // シェアサイクル: 近いポート 2 つ
  S.bike.ports.map((_, i) => [i, R.to("c" + i, pos("c" + i))]).filter(([, r]) => r).sort((a, b) => a[1].m - b[1].m).slice(0, 2)
    .forEach(([i, r]) => { near.c.push([i, Math.round(r.m)]); xl["c" + i] = r; });
  return { near, xl, O: best.id, xm: Math.round(best.r.m) };
}
// 右クリック（PC）・長押し（スマホ）で置いた地点: 吹き出しに住所を出し、「出発地に登録する」で出発にする
function placePoint(lon, lat) {
  if (!inArea(lon, lat)) {
    openPopup([lon, lat], `<div class="pp"><div class="pp-name">かわまる 地区2 の外です</div><div class="pp-row">地区2 の中に置いてください</div></div>`);
    return;
  }
  const X = nearOf([lon, lat]), name = addrOf(lon, lat);
  if (!X) {
    openPopup([lon, lat], `<div class="pp"><div class="pp-name">近くに歩ける道が見つかりません</div></div>`);
    return;
  }
  openPopup([lon, lat], `<div class="pp pp-pt"><div class="pp-kind">${PT_KIND}</div><div class="pp-name">${esc(name)}</div>
    <div class="pp-row"><span class="ic ic-walk"></span>${esc(stopName(X.O))} まで 徒歩 ${Math.max(1, mins(ws(X.xm)))}分 ${km(X.xm)}</div>
    <div class="pp-src">住所: 街区レベル位置参照情報 国土交通省（いちばん近い番地）</div>
    <button type="button" class="pp-btn go" data-x="1"><span class="ic ic-home-variant"></span>出発地に登録する</button></div>`, { cand: [lon, lat],
    onX: () => { S.pt = [lon, lat]; S.ptName = name; alt.setX(X.near); Object.assign(S, { O: X.O, xm: X.xm, xl: X.xl, useX: true }); fillForm(); reset(); } });
}
function setH(id) { S.H = id; reset(); }
// 出発・目的地を変えたら、2 と 3 は出しなおし
// 2・3 の中身を出す／まだなら「ここに〜が表示されます」を出す
function show(n, on) { $("sec" + n).hidden = !on; $("e" + n).hidden = on; }
function reset() {
  show(2, false); show(3, false); $("sum").hidden = true;
  S.res = null; S.sel = null; S.preview = null;
  syncForm(); drawRoute(); closePop();
}
// かわまるの乗車時間（乗り降りの時間を含む。取れない率の計算と同じ）
const soloOf = (p, q) => Engine.SVC_P + S.dist.drive(S.dist.ix[p], S.dist.ix[q]);
// 1 の下の、かわまるで行く経路のまとめ（時刻は 2 で決めるので、ここは乗る長さと歩く道だけ）
function renderSum() {
  const R = S.preview, items = routeItems(R).map((x) => x.kind === "node" ? Object.assign({}, x, { arr: null, dep: null }) : x);
  $("sum").innerHTML = `<div class="tp-row"><div class="sum-h"><span class="ic ic-van"></span>かわまるで行く経路<span class="tp-dur">（約 ${dur(R.arrive - R.leave)}）</span></div>${mapBtn()}</div>
    ${rtHtml(items).replace('class="rt"', 'class="rt notime"')}`;
  $("sum").hidden = false;
  $("sum").querySelector(".map-open").onclick = () => { S.sel = "demand"; if (S.res) markSel(); drawRoute(); openMapView(); };
}
async function search() {
  if (!(S.O && S.H)) return;
  show(2, true); show(3, false); S.res = null;
  // 地図: かわまるで行く経路（時刻は仮に 10:00 着）
  const X = hospOf(S.H).acc[0][0];
  S.sel = "demand"; S.preview = dmRoute(10 * 3600, soloOf(S.O, X));
  renderSum();
  $("pair").innerHTML = `<span class="ic ic-bus-stop"></span><b>${esc(stopName(S.O))}</b><span class="ar">→</span><span class="ic ic-bus-stop"></span><b>${esc(stopName(X))}</b>`;
  drawRoute(); fitRoute();
  $("cal").innerHTML = ""; renderScale();
  $("sum").scrollIntoView({ behavior: "smooth", block: "nearest" });
  await computeRisk();
  if (!S.date || dayState(S.date) !== "ok") pickDefaultDate();
  renderCal(); syncWhen();
}

// ------------------------------------------------------------------ 2. 日時（カレンダーと到着時刻）
// はじめに選んでおく日: 予約がまだできない 8〜21 日先の、通える日のうち取れない率がいちばん高い日（到着 10:00）
function pickDefaultDate() {
  if (S.T == null) S.T = 10 * 3600;
  let best = null;
  for (let i = 8; i <= 21; i++) {
    const d = addDays(today(), i);
    if (dayState(d) !== "ok" || !slotOk(d, SLOTS.indexOf(S.T))) continue;
    const v = dayValue(d);
    if (v != null && (!best || v > best.v)) best = { d, v };
  }
  S.date = best ? best.d : null;
}
function renderCal() {
  const t0 = today(), end = addDays(t0, 31), start = addDays(t0, -wdOf(t0));
  let h = WD.split("").map((w, i) => `<span class="wd${i >= 5 ? " we" : ""}">${w}</span>`).join("");
  for (let d = start; d <= end || wdOf(d) !== 0; d = addDays(d, 1)) {
    if (d > end) { h += `<span class="cd blank"></span>`; continue; }
    const st = dayState(d), first = d.getDate() === 1 || dkey(d) === dkey(t0);
    const lab = first ? `${d.getMonth() + 1}/${d.getDate()}` : d.getDate();
    const hol = isHol(d) || wdOf(d) === 6 ? " hol" : wdOf(d) === 5 ? " sat" : "";
    if (st === "past") { h += `<span class="cd past">${lab}</span>`; continue; }
    if (st !== "ok") { h += `<span class="cd off${hol}" title="${md(d)} ${st === "stop" ? "かわまるは運休" : "病院は休診"}"><span class="dn">${lab}</span><small>${st === "stop" ? "運休" : "休診"}</small></span>`; continue; }
    const v = dayValue(d), wx = S.wx.get(dkey(d));
    const l = v == null ? null : LV[level(v)];
    const sel = S.date && dkey(d) === dkey(S.date) ? " sel" : "", tod = dkey(d) === dkey(t0) ? " today" : "";
    h += `<button type="button" class="cd${hol}${sel}${tod}" data-k="${dkey(d)}" style="${l ? `background:${l.c};color:${l.ink}` : ""}" title="${md(d)}${v != null ? ` 取れない率 ${pct(v)}（${l.t}）` : ""}${wx ? `・昼の雨 ${pct(wx.p)}` : ""}">
      <span class="dn">${lab}</span><span class="pc">${v == null ? "" : pct(v)}</span>${wx && wx.p >= 0.5 ? `<span class="ic ic-weather-rainy rn"></span>` : ""}</button>`;
  }
  $("cal").innerHTML = h;
  $("cal").querySelectorAll("button.cd").forEach((b) => b.onclick = () => { S.date = parse(b.dataset.k); if (S.T != null && !slotOk(S.date, SLOTS.indexOf(S.T))) S.T = null; renderCal(); syncWhen(); });
  $("cal-at").textContent = S.T != null ? `（${fmt(S.T)} 着）` : "（受付時間の平均）";
}
function renderScale() {
  const om = [...S.wx.values()].some((x) => x.src === "om");
  const lastJ = [...S.wx.entries()].filter(([, x]) => x.src === "jma").map(([k]) => k).sort().pop();
  $("scale").innerHTML = LV.map((x) => `<span><i style="background:${x.c}"></i>${x.t}</span>`).join("") +
    `<span><i class="off"></i>休診・運休</span>` +
    (S.wx.size ? `<span class="wxs"><span class="ic ic-weather-rainy"></span>昼に雨の予報（${lastJ ? `〜${+lastJ.slice(4, 6)}/${+lastJ.slice(6)} 気象庁` : ""}${lastJ && om ? "・その先 " : ""}${om ? "Open-Meteo" : ""}）</span>` : "");
}
function syncWhen() {
  const ok = S.date && S.T != null && dayState(S.date) === "ok" && slotOk(S.date, SLOTS.indexOf(S.T));
  $("go2").disabled = !ok || !S.agg;
  $("dsel").innerHTML = S.date ? `<b>${md(S.date)}</b>` : `<span class="none">カレンダーでえらぶ</span>`;
  const b = $("time");
  if (S.T == null) { b.textContent = "えらぶ"; b.classList.add("empty"); b.style.removeProperty("--lv"); return; }
  b.classList.remove("empty");
  const p = S.date && predict(S.date, SLOTS.indexOf(S.T));
  b.innerHTML = `<span><b>${fmt(S.T)}</b> 着</span>${p ? `<span class="pv" style="background:${LV[level(p.v)].c};color:${LV[level(p.v)].ink}">${pct(p.v)}</span>` : ""}`;
}
function openTimePop() {
  const d = S.date;
  $("pop").hidden = false; $("pop").dataset.kind = "time";
  $("pop-title").textContent = d ? `到着時刻をえらぶ（${md(d)}）` : "到着時刻をえらぶ";
  $("pop-body").innerHTML = `<div class="tgrid">${SLOTS.map((t, si) => {
    const ok = !d || slotOk(d, si), p = d && predict(d, si);
    if (!ok || !p) return `<span class="tb off"><b>${fmt(t)}</b><small>${!ok ? "受付外" : "－"}</small></span>`;
    const l = LV[level(p.v)];
    return `<button type="button" class="tb${S.T === t ? " sel" : ""}" data-t="${t}" style="background:${l.c};color:${l.ink}"><b>${fmt(t)}</b><small>${pct(p.v)}</small></button>`;
  }).join("")}</div>
    <div class="scale">${LV.map((x) => `<span><i style="background:${x.c}"></i>${x.t}</span>`).join("")}</div>`;
  $("pop-body").querySelectorAll("button.tb").forEach((b) => b.onclick = () => { S.T = +b.dataset.t; closePop(); renderCal(); syncWhen(); });
  placePop($("time"));
}
function placePop(anchor) {
  const pane = $("pane"), r = anchor.getBoundingClientRect(), app = document.querySelector(".app").getBoundingClientRect();
  if (window.innerWidth > 900) {
    $("pop").style.left = (pane.offsetLeft + pane.offsetWidth + 10) + "px";
    $("pop").style.top = Math.max(12, Math.min(r.top - app.top - 60, app.height - $("pop").offsetHeight - 12)) + "px";
  } else { $("pop").style.left = ""; $("pop").style.top = ""; }
}
function closePop() { $("pop").hidden = true; }

// ------------------------------------------------------------------ 3. 通院経路
function results() {
  const d = S.date, T = S.T, si = SLOTS.indexOf(T), wd = wdOf(d), hol = isHol(d);
  const cal = Alt.cal(wd, hol);
  const risk = predict(d, si);
  const dm = dmRoute(T, S.pair.solo);
  const opts = {
    train: alt.train(okey(), S.H, T, cal.rail),
    bus: alt.busRoute(okey(), S.H, T, cal.bus),
    cycle: alt.cycle(okey(), S.H, T),
    early: early(d, si, risk),
  };
  S.res = { d, T, risk, dm, opts };
  S.sel = "demand";
  S.tab = ["train", "bus", "cycle", "early"].find((k) => !opts[k].none) || "train";
  S.stay = 0;
  show(3, true);
  renderDemand(); renderTabs(); drawRoute(); fitRoute();
  $("h3").scrollIntoView({ behavior: "smooth", block: "start" });
}
// 早めの便: 3 時間前までの到着のうち、取れない率が 10 ポイント以上下がる時刻。
//   待つ長さとのかねあいで選ぶ（1 時間早めるごとに 10 ポイントを足して、いちばん小さいもの）
function early(d, si, risk) {
  const c = [];
  for (let j = si - 1; j >= 0 && SLOTS[si] - SLOTS[j] <= 3 * 3600; j--) { const p = predict(d, j); if (p) c.push({ j, v: p.v, p }); }
  if (!c.length) return { none: "first" };
  const good = c.filter((x) => x.v <= risk.v - 0.10);
  if (!good.length) return { none: "flat", lo: Math.min(...c.map((x) => x.v)) };
  const sc = (x) => x.v + 0.10 * (SLOTS[si] - SLOTS[x.j]) / 3600;
  const pick = good.reduce((a, b) => sc(b) < sc(a) ? b : a);
  const T2 = SLOTS[pick.j], dm = dmRoute(T2, S.pair.solo);
  const dl = dm.steps.find((x) => x.type === "demand").t1, stays = alt.stays(S.H, dl, S.T, wdOf(d), isHol(d));
  return { T2, risk: pick.p, dm, dl, stays };
}
// 早めの便の経路（時間をつぶす場所 k 番目、なければ病院で待つ）
function earlyRoute(o) {
  const di = o.dm.steps.findIndex((x) => x.type === "demand"), pre = o.dm.steps.slice(0, di);   // pre: 地点から乗るバス停まで歩く
  const dmStep = o.dm.steps[di], wk = o.dm.steps[di + 1], X = dmStep.b, sp = o.stays[S.stay];
  if (!sp) {
    return { mode: "early", steps: [...pre, dmStep, { type: "walk", from: "s" + X, to: "h" + S.H, m: wk.m, t0: o.dl, t1: wk.t1 }, { type: "wait", t0: wk.t1, t1: S.T }], leave: o.dm.leave, arrive: S.T };
  }
  const t1 = o.dl + ws(sp.m1), t2 = t1 + sp.stay, t3 = t2 + ws(sp.m2);
  const steps = [...pre, dmStep,
    { type: "walk", from: "s" + X, to: "p" + sp.j, m: sp.m1, t0: o.dl, t1 },
    { type: "stay", j: sp.j, t0: t1, t1: t2 },
    { type: "walk", from: "p" + sp.j, to: "h" + S.H, m: sp.m2, t0: t2, t1: t3 }];
  if (S.T - t3 >= 60) steps.push({ type: "wait", t0: t3, t1: S.T });
  return { mode: "early", steps, leave: o.dm.leave, arrive: S.T };
}
const mapBtn = () => `<button type="button" class="map-open" aria-label="経路を地図で確認"><span class="ic ic-map-search-outline"></span>地図</button>`;
const riskBadge = (p, big) => { const l = LV[level(p.v)]; return `<span class="risk${big ? " big" : ""}" style="background:${l.c};color:${l.ink}">取れない率 <b>${pct(p.v)}</b></span><span class="risk-lv">${l.t}</span>`; };
function renderDemand() {
  const { d, risk, dm } = S.res;
  const open = addDays(d, -7), now = today();
  const book = open > now ? `<span class="tag lock"><span class="ic ic-calendar-lock-outline"></span>予約は ${md(open)} 0:00 から</span>` : `<span class="tag safe"><span class="ic ic-calendar-clock"></span>予約受付中</span>`;
  const f = risk.f.map((x) => `<span class="tag ${x.v > 0 ? "up" : "down"}"><span class="ic ic-${x.ic}"></span>${esc(x.t)} ${x.v > 0 ? "+" : "−"}${Math.abs(Math.round(x.v * 100))}%</span>`).join("");
  $("dm-card").innerHTML = `<div class="risk-row">${riskBadge(risk, true)}</div>
    <div class="tp-row"><div class="tp-time">${fmt(dm.leave)} <span class="ar">→</span> ${fmt(dm.arrive)} <span class="tp-dur">(${dur(dm.arrive - dm.leave)})</span></div>
      <span class="map-on"><span class="ic ic-map-search-outline"></span>表示中</span>${mapBtn()}</div>
    <div class="tp-tags">${book}${f}</div>
    ${rtHtml(routeItems(dm))}`;
  $("dm-card").classList.toggle("sel", S.sel === "demand");
  $("dm-card").onclick = (e) => {
    const open = e.target.closest(".map-open");
    if (S.sel !== "demand") { S.sel = "demand"; markSel(); drawRoute(); if (!open) fitRoute(); }
    if (open) openMapView();
  };
}
const NONE = {
  train: { from: "出発地から歩いて 2km 以内に駅がありません", to: "病院から歩いて 2km 以内に駅がありません", time: "この時刻までに着く電車がありません" },
  bus: { from: "出発地から歩いて 2km 以内に路線バスの停留所がありません", to: "病院から歩いて 2km 以内に路線バスの停留所がありません", time: "この時刻までに着く路線バスがありません" },
  cycle: { port: "近くにシェアサイクルのポートがありません", same: "出発地と病院のいちばん近いポートが同じです" },
  early: { first: "これより早い便はありません", flat: "早めても、取れない率はあまり下がりません" },
};
function tabHtml(k) {
  const o = S.res.opts[k], M = MODE[k];
  const t2 = o.none ? "なし" : k === "early" ? `${fmt(o.T2)} 着` : `${fmt(o.leave)} 発`;
  return `<button type="button" class="tab${S.tab === k ? " on" : ""}${o.none ? " none" : ""}" data-k="${k}" role="tab"><span class="ic ic-${M.ic}"></span><span class="t1">${M.t}</span><span class="t2">${t2}</span></button>`;
}
function renderTabs() {
  $("alt-tabs").innerHTML = ["train", "bus", "cycle", "early"].map(tabHtml).join("");
  $("alt-tabs").querySelectorAll(".tab").forEach((b) => b.onclick = () => { S.tab = b.dataset.k; S.stay = 0; S.sel = S.res.opts[S.tab].none ? S.sel : "alt"; renderTabs(); drawRoute(); fitRoute(); });
  renderAlt();
}
function walkTags(o) {
  const out = [];
  if (o.walkM) out.push(`<span class="tag${o.walkMax >= 1000 ? " risk" : ""}"><span class="ic ic-walk"></span>歩く ${km(o.walkM)}${o.walkMax >= 1000 ? `（いちばん長いところ ${km(o.walkMax)}）` : ""}</span>`);
  const nx = o.steps.filter((x) => x.type === "xfer").length;
  if (nx) out.push(`<span class="tag"><span class="ic ic-swap-horizontal"></span>乗り換え ${nx} 回</span>`);
  return out.join("");
}
function renderAlt() {
  const k = S.tab, o = S.res.opts[k], body = $("alt-body");
  body.classList.toggle("sel", S.sel === "alt" && !o.none);
  if (o.none) {
    let extra = "";
    if ((k === "train") && (o.none === "from" || o.none === "to")) {
      const n = alt.nearestStation(o.none === "from" ? (S.useX ? [S.pt[1], S.pt[0]] : S.O) : S.H);
      extra = `<p class="note">いちばん近い ${esc(S.rail.stations[n.i].name)} まで、まっすぐ ${km(n.d)}</p>`;
    }
    body.innerHTML = `<div class="none-card"><span class="ic ic-alert-circle-outline"></span><div><b>${NONE[k][o.none]}</b>${o.none === "flat" ? `<p class="note">3 時間前までで、いちばん低いのは ${pct(o.lo)}</p>` : ""}${extra}</div></div>`;
    body.onclick = null;
    return;
  }
  if (k === "early") {
    const r = earlyRoute(o);
    const sub = o.stays.length ? `<div class="stabs">${o.stays.map((sp, i) => {
      const s = S.spots[sp.j];
      return `<button type="button" class="stab${i === S.stay ? " on" : ""}" data-i="${i}" style="--g:${GROUP_COLOR[s[2]]}"><span class="ic ic-${KIND_ICON[s[0]]}"></span><span>${esc(s[1])}</span><small>${dur(sp.stay)}</small></button>`;
    }).join("")}</div>` : `<p class="note">病院のまわりに、時間をつぶせる場所が見つかりません。病院で待ちます。</p>`;
    body.innerHTML = `<div class="risk-row">${riskBadge(o.risk)}</div>
      <div class="tp-row"><div class="tp-time">${fmt(r.leave)} <span class="ar">→</span> ${fmt(S.T)} <span class="tp-dur">(${dur(S.T - r.leave)})</span></div>
        <span class="map-on"><span class="ic ic-map-search-outline"></span>表示中</span>${mapBtn()}</div>
      <div class="tp-ttl">${fmt(o.T2)} 着の便を予約して、${dur(S.T - o.T2)} 病院のまわりで過ごす</div>
      ${sub}${rtHtml(routeItems(r))}`;
    body.querySelectorAll(".stab").forEach((b) => b.onclick = (e) => { e.stopPropagation(); S.stay = +b.dataset.i; S.sel = "alt"; renderAlt(); drawRoute(); fitRoute(); });
  } else {
    const extra = k === "cycle" ? `<span class="tag"><span class="ic ic-information-outline"></span>HELLO CYCLING の会員登録が要ります</span>` : "";
    body.innerHTML = `<div class="tp-row"><div class="tp-time">${fmt(o.leave)} <span class="ar">→</span> ${fmt(o.arrive)} <span class="tp-dur">(${dur(o.arrive - o.leave)})</span></div>
        <span class="map-on"><span class="ic ic-map-search-outline"></span>表示中</span>${mapBtn()}</div>
      <div class="tp-tags">${walkTags(o)}${extra}</div>
      ${rtHtml(routeItems(o))}`;
  }
  body.onclick = (e) => {
    const open = e.target.closest(".map-open");
    if (S.sel !== "alt") { S.sel = "alt"; markSel(); drawRoute(); if (!open) fitRoute(); }
    if (open) openMapView();
  };
}
function markSel() {
  $("dm-card").classList.toggle("sel", S.sel === "demand");
  $("alt-body").classList.toggle("sel", S.sel === "alt" && !S.res.opts[S.tab].none);
}
function shownRoute() {
  if (!S.res) return S.preview && S.sel === "demand" ? S.preview : null;
  if (S.sel === "demand") return S.res.dm;
  const o = S.res.opts[S.tab];
  if (o.none) return S.res.dm;
  return S.tab === "early" ? earlyRoute(o) : o;
}

// 経路を、乗換案内の結果のような縦の時系列にする
function placeName(k) {
  const i = k.slice(1);
  switch (k[0]) {
    case "x": return S.ptName;
    case "s": return stopName(i);
    case "h": return hospOf(i).name;
    case "r": return S.rail.stations[+i].name;
    case "b": return S.bus.poles[+i][0];
    case "c": return S.bike.ports[+i][0];
    case "p": { const s = S.spots[+i]; return s[3] || s[1]; }
  }
  return k;
}
const placeIcon = (k) => ({ x: "home-variant", s: "bus-stop", h: "hospital-building", r: "train", b: "bus", c: "bicycle", p: "map-marker" }[k[0]]);
function routeItems(R) {
  const items = [];
  const node = (key, x) => {
    const last = items[items.length - 1];
    if (last && last.kind === "node" && last.key === key) {
      if (x.dep != null) last.dep = x.dep;
      if (last.arr == null && x.arr != null) last.arr = x.arr;
      last.subs.push(...(x.subs || []));
      return last;
    }
    const n = Object.assign({ kind: "node", key, subs: [], arr: null, dep: null, name: placeName(key), icon: placeIcon(key) }, x);
    items.push(n); return n;
  };
  const lines = S.rail.lines;
  for (const s of R.steps) {
    switch (s.type) {
      case "walk":
        node(s.from, { dep: s.t0 });
        items.push({ kind: "seg", mode: "walk", sec: s.t1 - s.t0, m: s.m });
        node(s.to, { arr: s.t1 });
        break;
      case "demand":
        node("s" + s.a, { dep: s.t0, subs: [] });
        items.push({ kind: "seg", mode: "demand", label: "デマンドバス かわまる 地区2", sec: s.t1 - s.t0 });
        node("s" + s.b, { arr: s.t1 });
        break;
      case "train": {
        const L = lines[s.line];
        node("r" + s.a, { dep: s.t0 });
        items.push({ kind: "seg", mode: "train", color: L.color, label: `${L.name} ${s.kind}`, sub: `${s.dest}行`, sec: s.t1 - s.t0 });
        node("r" + s.b, { arr: s.t1 });
        break;
      }
      case "xfer":
        if (s.to != null) {
          node("r" + s.at, { subs: ["乗り換え（歩いて移動）"] });
          items.push({ kind: "seg", mode: "walk", sec: s.walk });
          node("r" + s.to, { arr: s.t0 + s.walk, dep: s.t1 });
        } else node("r" + s.at, { dep: s.t1, subs: [`乗り換え ${dur(s.t1 - s.t0)}`] });
        break;
      case "bus":
        node("b" + s.a, { dep: s.t0 });
        items.push({ kind: "seg", mode: "bus", label: `西武バス ${s.name}`, sub: `${s.dest}行・${s.stops} 停留所`, sec: s.t1 - s.t0 });
        node("b" + s.b, { arr: s.t1 });
        break;
      case "bike": {
        node("c" + s.a, { dep: s.t0, subs: ["自転車を借りる"] });
        items.push({ kind: "seg", mode: "cycle", label: "シェアサイクル HELLO CYCLING", sub: `約 ${km(s.m)}`, sec: s.ride });
        node("c" + s.b, { arr: s.t1, subs: ["自転車を返す"] });
        break;
      }
      case "stay": {
        const sp = S.spots[s.j];
        node("p" + s.j, { arr: s.t0, dep: s.t1, icon: KIND_ICON[sp[0]], group: sp[2], subs: [`<span style="color:${GROUP_COLOR[sp[2]]}"><span class="ic ic-${KIND_ICON[sp[0]]}"></span>${esc(sp[1])}で ${dur(s.t1 - s.t0)} 過ごす</span>`] });
        break;
      }
      case "wait":
        node("h" + S.H, { subs: [`病院で ${dur(s.t1 - s.t0)} 待つ`] });
        break;
    }
  }
  return items;
}
function rtRow(x, i, items) {
  if (x.kind === "seg") {
    const M = MODE[x.mode], color = x.color || M.c;
    if (x.mode === "walk") return `<div class="rt-seg walk"><div class="rt-t"></div><div class="rt-rail"><i style="border-color:${MODE.walk.c}"></i></div>
      <div class="rt-body"><div class="rt-mode walk"><span class="ic ic-walk"></span>${x.m != null && x.m < 30 ? "徒歩 すぐ" : `徒歩 ${Math.max(1, mins(x.sec))}分`}${x.m != null && x.m >= 30 ? `<span class="rt-dist${x.m >= 1000 ? " far" : ""}">${km(x.m)}</span>` : ""}</div></div></div>`;
    return `<div class="rt-seg bus"><div class="rt-t"></div><div class="rt-rail"><i style="background:${color}"></i></div>
      <div class="rt-body"><div class="rt-mode" style="color:${color}"><span class="ic ic-${M.ic}"></span>${esc(x.label)}<span class="rt-min">${mins(x.sec)}分</span></div>${x.sub ? `<div class="rt-mt">${esc(x.sub)}</div>` : ""}</div></div>`;
  }
  const end = i === 0 || i === items.length - 1;
  const type = x.key[0] === "h" ? "hosp" : x.key[0] === "p" ? "spot" : "stop";
  const times = [x.arr != null ? `<b>${fmt(x.arr)}</b>` : "", x.dep != null && x.dep !== x.arr ? `<span>${fmt(x.dep)}</span>` : ""].filter(Boolean);
  return `<div class="rt-node ${type}${end ? " end" : ""}"><div class="rt-t">${x.arr == null && x.dep != null ? `<b>${fmt(x.dep)}</b>` : times.join("")}</div>
    <div class="rt-rail"><span class="dot ${type}"${x.group ? ` style="border-color:${GROUP_COLOR[x.group]};color:${GROUP_COLOR[x.group]}"` : ""}><span class="ic ic-${x.icon}"></span></span></div>
    <div class="rt-body"><div class="rt-name">${esc(x.name)}</div>
    ${x.subs.map((t) => `<div class="rt-sub">${t}</div>`).join("")}</div></div>`;
}
const rtHtml = (items) => `<div class="rt">${items.map((x, i) => rtRow(x, i, items)).join("")}</div>`;

// ------------------------------------------------------------------ 地図の線
function decode(str) {
  let i = 0, lat = 0, lon = 0; const out = [];
  while (i < str.length) {
    for (const k of [0, 1]) {
      let b, shift = 0, res = 0;
      do { b = str.charCodeAt(i++) - 63; res |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      const d = (res & 1) ? ~(res >> 1) : (res >> 1);
      if (k === 0) lat += d; else lon += d;
    }
    out.push([lon / 1e5, lat / 1e5]);
  }
  return out;
}
function pos(k) {
  const i = k.slice(1);
  switch (k[0]) {
    case "x": return S.pt;
    case "s": { const s = S.base.stops[i]; return [s[2], s[1]]; }
    case "h": { const h = hospOf(i); return [h.lon, h.lat]; }
    case "r": { const s = S.rail.stations[+i]; return [s.lon, s.lat]; }
    case "b": { const p = S.bus.poles[+i]; return [p[2], p[1]]; }
    case "c": { const p = S.bike.ports[+i]; return [p[2], p[1]]; }
    case "p": { const p = S.spots[+i]; return [p[5], p[4]]; }
  }
}
function walkLine(a, b) {
  if (a === "x" && S.xl[b]) { const r = S.xl[b]; return r.pts || (r.pts = r.line()); }   // 地点からは画面の中で計算した道
  let w = S.walk[`${a}|${b}`], rev = false;
  if (!w) { w = S.walk[`${b}|${a}`]; rev = true; }
  let pts = w ? decode(w[0]) : [];
  if (rev) pts.reverse();
  return [pos(a), ...pts, pos(b)];
}
function carLine(a, b) {
  const k = a < b ? `${a}|${b}` : `${b}|${a}`, enc = S.geom[k];
  let pts = enc ? decode(enc) : [];
  if (enc && a > b) pts.reverse();
  return [pos("s" + a), ...pts, pos("s" + b)];
}
function railLine(a, b) {
  const k = a < b ? `${a}|${b}` : `${b}|${a}`;
  let pts = (S.rail.paths[k] || []).slice();
  if (a > b) pts.reverse();
  return [pos("r" + a), ...pts, pos("r" + b)];
}
function busLine(s) {
  const pt = S.bus.patterns[s.k];
  let pts = [];
  for (let i = s.ia; i < s.ib; i++) {
    const enc = S.bus.shape[`${pt.poles[i]}|${pt.poles[i + 1]}`];
    pts = pts.concat(enc ? decode(enc) : [pos("b" + pt.poles[i]), pos("b" + pt.poles[i + 1])]);
  }
  return [pos("b" + s.a), ...pts, pos("b" + s.b)];
}
function bikeLine(s) {
  const r = S.bike.ride[`c${s.a}|c${s.b}`];
  return [pos("c" + s.a), ...(r ? decode(r[0]) : []), pos("c" + s.b)];
}
const pt = (c, p = {}) => ({ type: "Feature", geometry: { type: "Point", coordinates: c }, properties: p });
const fc = (f) => ({ type: "FeatureCollection", features: f });
function drawRoute() {
  if (!map || !map.getSource("route")) return;
  const R = shownRoute(), F = [], marks = [];
  const line = (c, mode, color) => c.length > 1 && F.push({ type: "Feature", geometry: { type: "LineString", coordinates: c }, properties: { mode, color } });
  if (R) {
    for (const s of R.steps) {
      if (s.type === "walk") line(walkLine(s.from, s.to), "walk", MODE.walk.c);
      if (s.type === "demand") line(carLine(s.a, s.b), "ride", ME);
      if (s.type === "train") line(railLine(s.a, s.b), "ride", S.rail.lines[s.line].color);
      if (s.type === "xfer" && s.to != null) line([pos("r" + s.at), pos("r" + s.to)], "walk", MODE.walk.c);
      if (s.type === "bus") line(busLine(s), "ride", MODE.bus.c);
      if (s.type === "bike") line(bikeLine(s), "ride", MODE.cycle.c);
      if (s.type === "stay") { const sp = S.spots[s.j]; marks.push(pt(pos("p" + s.j), { icon: "pin-" + sp[2], label: sp[3] || sp[1] })); }
    }
    for (const s of R.steps) {
      const at = (k, ic) => marks.push(pt(pos(k), { icon: ic, label: placeName(k), small: 1 }));
      if (s.type === "train") { at("r" + s.a, "pt-train"); at("r" + s.b, "pt-train"); }
      if (s.type === "bus") { at("b" + s.a, "pt-bus"); at("b" + s.b, "pt-bus"); }
      if (s.type === "bike") { at("c" + s.a, "pt-cycle"); at("c" + s.b, "pt-cycle"); }
      if (s.type === "demand" && s.b !== S.O) at("s" + s.b, "pt-demand");
      if (s.type === "demand" && S.useX) at("s" + s.a, "pt-demand");
    }
  }
  if (S.useX) marks.push(pt(S.pt, { icon: "pin-pt", label: S.ptName }));
  else if (S.O) marks.push(pt(pos("s" + S.O), { icon: "pin-home", label: stopName(S.O) }));
  if (S.H) marks.push(pt(pos("h" + S.H), { icon: "pin-hosp", label: hospOf(S.H).name }));
  S.coords = F.flatMap((f) => f.geometry.coordinates).concat(marks.map((m) => m.geometry.coordinates));
  map.getSource("route").setData(fc(F));
  map.getSource("marks").setData(fc(marks));
  legend(R);
}
function mapPad(p) {
  if (small()) {   // 上は凡例、下は出典の帯をよける
    const lg = $("legend"), at = document.querySelector(".maplibregl-ctrl-bottom-right");
    return { top: lg.offsetTop + lg.offsetHeight + 16, bottom: (at ? at.offsetHeight : 40) + 16, left: 30, right: 56 };
  }
  const ly = $("layers"), lg = $("legend"), h = $("map").offsetHeight;
  return { top: Math.max(p, ly.offsetTop + ly.offsetHeight + 24), bottom: Math.max(p + 40, h - lg.offsetTop + 24), left: p + 10, right: p + 50 };
}
const bbox = (cs) => { const xs = cs.map((c) => c[0]), ys = cs.map((c) => c[1]); return [[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]]; };
function fitRoute() { if (map && S.coords && S.coords.length && mapShown()) map.fitBounds(bbox(S.coords), { padding: mapPad(60), maxZoom: 16, duration: 700 }); }
function fitArea() {
  if (!mapShown()) return;
  const g = S.base.area, ring = g.type === "Polygon" ? g.coordinates[0] : g.coordinates.flatMap((p) => p[0]);
  map.fitBounds(bbox(ring), { padding: mapPad(30), duration: 0 });
}
const SW = (c, walk) => walk ? `<span class="sw walk" style="--c:${c}"></span>` : `<span class="sw ride" style="--c:${c}"></span>`;
function legend(R) {
  const rows = [];
  if (R) {
    for (const s of R.steps) {
      const row = s.type === "demand" ? `${SW(ME)}かわまる` : s.type === "train" ? `${SW(S.rail.lines[s.line].color)}${S.rail.lines[s.line].name}` :
        s.type === "bus" ? `${SW(MODE.bus.c)}路線バス（西武バス）` : s.type === "bike" ? `${SW(MODE.cycle.c)}シェアサイクル` : s.type === "walk" ? `${SW(MODE.walk.c, true)}歩く` : null;
      if (row && !rows.includes(`<div>${row}</div>`)) rows.push(`<div>${row}</div>`);
    }
  }
  rows.push(`<div><span class="lg-stop" style="background:${STOP_C}"></span>かわまるのバス停（地区2）</div>`);
  rows.push(`<div><span class="lg-dot" style="background:#e03131"></span>病院・診療所</div>`);
  $("legend").innerHTML = rows.join("");
}

// ------------------------------------------------------------------ 地図の部品
async function svgImg(name, color, px) {
  const svg = (await (await fetch(`icons/${name}.svg`)).text()).replace(/currentColor/g, color).replace(/width="1em" height="1em"/, `width="${px}" height="${px}"`);
  const img = new Image(); img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg); await img.decode();
  return img;
}
async function icon(name, fg, bg, size = 44, ring = "#fff") {
  const img = await svgImg(name, fg, size * 0.58);
  const c = document.createElement("canvas"); c.width = c.height = size;
  const x = c.getContext("2d");
  x.beginPath(); x.arc(size / 2, size / 2, size / 2 - 3, 0, Math.PI * 2);
  x.fillStyle = bg; x.fill();
  x.lineWidth = 3; x.strokeStyle = ring; x.stroke();
  x.drawImage(img, size * 0.21, size * 0.21, size * 0.58, size * 0.58);
  return x.getImageData(0, 0, size, size);
}
async function stopIcon(bg, name = "bus-stop") {
  const size = 30, img = await svgImg(name, "#fff", 20);
  const c = document.createElement("canvas"); c.width = c.height = size;
  const x = c.getContext("2d");
  x.beginPath(); x.roundRect(3, 3, size - 6, size - 6, 6); x.fillStyle = bg; x.fill(); x.lineWidth = 2.5; x.strokeStyle = "#fff"; x.stroke();
  x.drawImage(img, 5, 5, 20, 20);
  return x.getImageData(0, 0, size, size);
}
async function pin(name, bg) {
  const w = 44, h = 56;
  const img = await svgImg(name, "#fff", 24);
  const c = document.createElement("canvas"); c.width = w; c.height = h;
  const x = c.getContext("2d");
  x.beginPath(); x.moveTo(w / 2, h - 2); x.lineTo(w / 2 - 11, 34); x.lineTo(w / 2 + 11, 34); x.closePath();
  x.arc(w / 2, 21, 19, 0, Math.PI * 2);
  x.fillStyle = bg; x.fill(); x.lineWidth = 2.5; x.strokeStyle = "#fff"; x.stroke();
  x.beginPath(); x.arc(w / 2, 21, 16.5, 0, Math.PI * 2); x.fillStyle = bg; x.fill();
  x.drawImage(img, w / 2 - 12, 9, 24, 24);
  return x.getImageData(0, 0, w, h);
}
// 背景地図: OpenFreeMap の positron から、水・公園・道路・鉄道と市町の名前だけを残す
const KEEP = new Set(["background", "park", "water", "waterway",
  "highway_minor", "highway_major_casing", "highway_major_inner", "highway_major_subtle",
  "highway_motorway_casing", "highway_motorway_inner", "highway_motorway_subtle", "railway",
  "label_city", "label_town"]);
async function baseStyle() {
  const st = await (await fetch("https://tiles.openfreemap.org/styles/positron")).json();
  st.layers = st.layers.filter((l) => KEEP.has(l.id)).map((l) => {
    if (l.type === "symbol") {
      l.layout = Object.assign({}, l.layout, { "text-field": ["coalesce", ["get", "name:ja"], ["get", "name"]] });
      l.paint = Object.assign({}, l.paint, { "text-color": "#8a939b", "text-halo-color": "#fff", "text-halo-width": 1.5 });
    }
    if (l.id === "railway") l.paint = Object.assign({}, l.paint, { "line-color": "#c3c8cd", "line-width": 1.2 });
    return l;
  });
  return st;
}
function closedText(H) {
  const out = [];
  const offW = WD.split("").filter((w, i) => H.ow[i] === "0");
  if (offW.length) out.push(`${offW.join("・")}曜`);
  for (let n = 0; n < 5; n++) for (let i = 0; i < 7; i++) if (H.ow[i] === "1" && H.wk[n * 7 + i] === "0") out.push(`第${n + 1}${WD[i]}曜`);
  if (H.hol === "0") out.push("祝日");
  return out.join("、");
}
function hospPopup(H) {
  const rc = Object.keys(H.rc).length ? H.rc : H.sh, lab = Object.keys(H.rc).length ? "外来受付" : "診療時間";
  const groups = [];
  for (const w of (WD + "祝").split("")) {
    if (!rc[w]) continue;
    const txt = rc[w].map(([a, b]) => `${a.replace(/^0/, "")}〜${b.replace(/^0/, "")}`).join("、");
    const g = groups.find((x) => x.txt === txt);
    if (g) g.days += w; else groups.push({ days: w, txt });
  }
  const rows = groups.map((g) => `<tr><th>${g.days}</th><td>${g.txt}</td></tr>`).join("");
  const closed = closedText(H);
  const deps = H.deps.slice(0, 8).join("、") + (H.deps.length > 8 ? ` ほか ${H.deps.length - 8}` : "");
  return `<div class="pp">
    <div class="pp-kind" style="color:#c92a2a">${H.kind}</div>
    <div class="pp-name">${esc(H.name)}</div>
    <div class="pp-addr">${esc(H.addr)}</div>
    ${rows ? `<div class="pp-h">${lab}</div><table class="pp-t">${rows}</table>` : ""}
    ${closed ? `<div class="pp-row"><b>休診</b> ${esc(closed)}</div>` : ""}
    ${H.other ? `<div class="pp-row"><b>ほかの休み</b> ${esc(H.other.replace(/（改行）/g, "、"))}</div>` : ""}
    ${deps ? `<div class="pp-row"><b>診療科</b> ${esc(deps)}</div>` : ""}
    ${H.hp ? `<div class="pp-row"><a href="${esc(H.hp)}" target="_blank" rel="noopener">ホームページ</a></div>` : ""}
    <div class="pp-src">出典: 医療情報ネット（${S.base.med_asof}時点）</div>
    <button type="button" class="pp-btn go" data-h="${H.id}">目的地にする</button></div>`;
}
//   opt.cand: まだ登録していない地点（仮の印を出す）。opt.onX: 「出発地に登録する」を押したとき
function openPopup(lngLat, html, opt = {}) {
  if (popup) popup.remove();
  // 長押しの指を離したときの click で、開いたばかりの吹き出しが閉じないように、閉じるのは自分でする
  const at = Date.now();
  const p = popup = new maplibregl.Popup({ maxWidth: "300px", offset: opt.cand ? [0, -30] : 14, closeOnClick: false }).setLngLat(lngLat).setHTML(html).addTo(map);
  const off = () => { if (!justHeld() && Date.now() - at > 300) p.remove(); };
  map.on("click", off);
  setCand(opt.cand || null);
  p.on("close", () => { map.off("click", off); if (popup === p) { popup = null; setCand(null); } });
  p.getElement().querySelectorAll(".pp-btn").forEach((b) => b.onclick = () => {
    if (b.dataset.x) opt.onX(); else if (b.dataset.h) setH(b.dataset.h); else setO(b.dataset.s);
    p.remove();
    if (S.pick) closeMapView();   // スマホで地図から選んでいたら、選んだところで地図を閉じる
  });
}
// 登録前の地点の仮の印
function setCand(c) { if (map && map.getSource("cand")) map.getSource("cand").setData(fc(c ? [pt(c, {})] : [])); }
// スマホ: 地図ははじめは出さない。「地図」ボタンで、画面の手前に全面で開く（寄り道提案ナビと同じ）
const small = () => matchMedia("(max-width: 900px)").matches;
const mapShown = () => !small() || $("mapwrap").classList.contains("open");
//   pick: "O"（出発のバス停をえらぶ）／"H"（病院をえらぶ）。選ぶものだけを地図に出し、押すと吹き出しから選べる
function openMapView(pick) {
  if (!small() || $("mapwrap").classList.contains("open")) return;
  S.pick = pick || null;
  $("mapwrap").classList.add("open");
  $("mapwrap").classList.toggle("picking", !!S.pick);
  $("mapwrap").classList.toggle("pick-o", S.pick === "O");
  $("map-ttl").textContent = S.pick === "O" ? "出発地をえらぶ" : S.pick === "H" ? "病院をえらぶ" : "経路の地図";
  document.body.classList.add("map-open-body");
  closePop();
  history.pushState({ mapView: 1 }, "");   // 戻るボタンで閉じられるように
  if (!map) return;
  if (S.pick) for (const id of ["stops", "hosps", "stations", "poles", "ports"]) map.setLayoutProperty(id, "visibility", id === (S.pick === "O" ? "stops" : "hosps") ? "visible" : "none");
  map.resize();
  if (S.pick) fitArea(); else fitRoute();
}
function hideMapView() {
  $("mapwrap").classList.remove("open", "picking", "pick-o");
  document.body.classList.remove("map-open-body");
  if (popup) popup.remove();
  if (S.pick && map) for (const id of ["stops", "hosps", "stations", "poles", "ports"]) map.setLayoutProperty(id, "visibility", $("ly-" + id).checked ? "visible" : "none");
  S.pick = null;
}
function closeMapView() { if (history.state && history.state.mapView) history.back(); else hideMapView(); }

let HELD = 0;
const justHeld = () => Date.now() - HELD < 500;   // 長押しの指を離した直後の click は、バス停などを押したことにしない
// PC は右クリック、スマホは長押し（MapLibre に長押しはないので、指が 0.55 秒動かなければ）。Android は長押しで contextmenu も来るので 1 回にまとめる
function pressHold(m, fn) {
  const el = m.getCanvasContainer();
  let tm = null, p0 = null, last = 0, held = false;
  const cancel = () => { clearTimeout(tm); tm = null; };
  const fire = (lng, lat) => { if (Date.now() - last < 1000) return; last = HELD = Date.now(); fn(lng, lat); };
  const xy = (t) => { const r = el.getBoundingClientRect(); return [t.clientX - r.left, t.clientY - r.top]; };
  el.addEventListener("touchstart", (e) => {
    cancel();
    if (e.touches.length !== 1) return;
    p0 = xy(e.touches[0]);
    held = false;
    tm = setTimeout(() => { tm = null; held = true; const ll = m.unproject(p0); fire(ll.lng, ll.lat); }, 550);
  }, { passive: true });
  el.addEventListener("touchmove", (e) => { if (tm && Math.hypot(...xy(e.touches[0]).map((v, i) => v - p0[i])) > 10) cancel(); }, { passive: true });
  el.addEventListener("touchend", () => { cancel(); if (held) { HELD = Date.now(); held = false; } });
  el.addEventListener("touchcancel", cancel);
  m.on("contextmenu", (e) => { e.preventDefault(); cancel(); fire(e.lngLat.lng, e.lngLat.lat); });
}

async function buildMap() {
  const m = new maplibregl.Map({ container: "map", style: await baseStyle(), center: [139.49, 35.89], zoom: 12.5, attributionControl: false });
  m.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
  m.dragRotate.disable(); m.touchZoomRotate.disableRotation();   // 右ボタンは出発地点を置くのに使う（回転はしない）
  m.addControl(new maplibregl.AttributionControl({ customAttribution:
    `データ: <a href="https://ckan.odpt.org/" target="_blank" rel="noopener">公共交通オープンデータセンター</a>・医療情報ネット・気象庁・Open-Meteo ほか／<a href="about.html">出典の詳細</a>` }), "bottom-right");
  await new Promise((r) => m.on("load", r));
  m.addImage("pin-home", await pin("bus-stop", "#343a40"));
  m.addImage("pin-pt", await pin("home-variant", "#343a40"));
  m.addImage("pin-cand", await pin("home-variant", "#1c7ed6"));
  m.addImage("pin-hosp", await pin("hospital-building", "#c92a2a"));
  for (const g of Object.keys(GROUP_COLOR)) m.addImage("pin-" + g, await pin("map-marker", GROUP_COLOR[g]));
  m.addImage("hosp", await icon("hospital-building", "#fff", "#e03131", 32));
  m.addImage("stop", await stopIcon(STOP_C));
  m.addImage("station", await icon("train", "#fff", "#343a40", 36));
  m.addImage("pole", await icon("bus", "#fff", MODE.bus.c, 28));
  m.addImage("port", await icon("bicycle", "#fff", MODE.cycle.c, 28));
  m.addImage("pt-train", await icon("train", "#fff", MODE.train.c, 34));
  m.addImage("pt-bus", await icon("bus", "#fff", MODE.bus.c, 34));
  m.addImage("pt-cycle", await icon("bicycle", "#fff", MODE.cycle.c, 34));
  m.addImage("pt-demand", await stopIcon(ME));

  m.addSource("area", { type: "geojson", data: fc([{ type: "Feature", geometry: S.base.area, properties: {} }]) });
  m.addLayer({ id: "area-f", type: "fill", source: "area", paint: { "fill-color": STOP_C, "fill-opacity": 0.06 } });
  m.addLayer({ id: "area-l", type: "line", source: "area", paint: { "line-color": STOP_C, "line-width": 2, "line-opacity": 0.7 } });

  const sym = (id, data, img, size, opt = {}) => {
    m.addSource(id, { type: "geojson", data });
    m.addLayer({ id, type: "symbol", source: id, minzoom: opt.minzoom || 0, layout: {
      "icon-image": img, "icon-size": ["interpolate", ["linear"], ["zoom"], 11, size[0], 15, size[1]], "icon-allow-overlap": true,
      "text-field": ["step", ["zoom"], "", opt.textZ || 15, ["get", "name"]], "text-size": 10.5, "text-offset": [0, 1.2], "text-anchor": "top", "text-font": ["Noto Sans Regular"], "text-optional": true },
      paint: { "text-color": opt.ink || "#343a40", "text-halo-color": "#fff", "text-halo-width": 1.3 } });
  };
  sym("ports", fc(S.bike.ports.map((p, i) => pt([p[2], p[1]], { id: i, name: p[0] }))), "port", [0.4, 0.7], { minzoom: 12, ink: MODE.cycle.c });
  sym("poles", fc(S.bus.poles.map((p, i) => pt([p[2], p[1]], { id: i, name: p[0] }))), "pole", [0.35, 0.65], { minzoom: 12, ink: MODE.bus.c });
  sym("stops", fc(Object.entries(S.base.stops).map(([id, s]) => pt([s[2], s[1]], { id, name: s[0] }))), "stop", [0.35, 0.75]);
  sym("hosps", fc(S.base.hosp.map((h) => pt([h.lon, h.lat], { id: h.id, name: h.name }))), "hosp", [0.45, 0.85], { textZ: 14, ink: "#c92a2a" });
  sym("stations", fc(S.rail.stations.filter((s, i) => !(s.name === "川越駅" && s.line === "JK")).map((s) => pt([s.lon, s.lat], { name: s.name }))), "station", [0.5, 0.8], { textZ: 11, ink: "#212529" });
  m.setLayoutProperty("stations", "text-size", 12);

  // 経路: 乗り物は白いふちの実線、歩きは点線
  m.addSource("route", { type: "geojson", data: fc([]) });
  const isM = (k) => ["==", ["get", "mode"], k];
  m.addLayer({ id: "route-case", type: "line", source: "route", filter: isM("ride"), layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#fff", "line-width": 12 } });
  m.addLayer({ id: "route-ride", type: "line", source: "route", filter: isM("ride"), layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": ["get", "color"], "line-width": 7 } });
  m.addLayer({ id: "route-walk-case", type: "line", source: "route", filter: isM("walk"), layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#fff", "line-opacity": 0.9, "line-width": 7 } });
  m.addLayer({ id: "route-walk", type: "line", source: "route", filter: isM("walk"), layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": ["get", "color"], "line-width": 4, "line-dasharray": [0.1, 1.8] } });
  m.addSource("marks", { type: "geojson", data: fc([]) });
  m.addLayer({ id: "marks", type: "symbol", source: "marks", layout: {
    "icon-image": ["get", "icon"], "icon-anchor": ["case", ["has", "small"], "center", "bottom"], "icon-size": ["case", ["has", "small"], 0.75, 0.85], "icon-allow-overlap": true,
    "text-field": ["get", "label"], "text-size": ["case", ["has", "small"], 11, 12.5], "text-anchor": "top", "text-offset": ["case", ["has", "small"], ["literal", [0, 1]], ["literal", [0, 0.3]]],
    "text-font": ["Noto Sans Bold"], "text-optional": true },
    paint: { "text-color": "#212529", "text-halo-color": "#fff", "text-halo-width": 1.8 } });

  for (const id of ["stops", "hosps", "stations", "poles", "ports"]) m.setLayoutProperty(id, "visibility", $("ly-" + id).checked ? "visible" : "none");
  m.on("click", "hosps", (e) => !justHeld() && openPopup(e.features[0].geometry.coordinates, hospPopup(hospOf(e.features[0].properties.id))));
  m.on("click", "stops", (e) => {
    if (justHeld() || m.queryRenderedFeatures(e.point, { layers: ["hosps"] }).length) return;
    const f = e.features[0];
    openPopup(f.geometry.coordinates, `<div class="pp"><div class="pp-kind" style="color:${STOP_C}">かわまるのバス停・地区2</div><div class="pp-name">${esc(f.properties.name)}</div>
      <button type="button" class="pp-btn go" data-s="${f.properties.id}">出発地にする</button></div>`);
  });
  const info = (layer, kind, color, src) => m.on("click", layer, (e) => {
    if (justHeld() || m.queryRenderedFeatures(e.point, { layers: ["hosps", "stops"] }).length) return;
    const f = e.features[0];
    openPopup(f.geometry.coordinates, `<div class="pp"><div class="pp-kind" style="color:${color}">${kind}</div><div class="pp-name">${esc(f.properties.name)}</div><div class="pp-src">${src}</div></div>`);
  });
  m.addSource("cand", { type: "geojson", data: fc([]) });
  m.addLayer({ id: "cand", type: "symbol", source: "cand", layout: { "icon-image": "pin-cand", "icon-anchor": "bottom", "icon-size": 0.85, "icon-allow-overlap": true } });
  pressHold(m, placePoint);
  info("poles", "路線バスの停留所（西武バス）", MODE.bus.c, "出典: 公共交通オープンデータセンター");
  info("ports", "シェアサイクルのポート（HELLO CYCLING）", MODE.cycle.c, "出典: 公共交通オープンデータセンター");
  for (const l of ["hosps", "stops", "poles", "ports"]) {
    m.on("mouseenter", l, () => m.getCanvas().style.cursor = "pointer");
    m.on("mouseleave", l, () => m.getCanvas().style.cursor = "");
  }
  return m;
}

// ------------------------------------------------------------------ はじめに入れておく条件
// 寺尾公民館 → 山田整形外科医院（上福岡駅のそば）。実績で多い行き先で、平日 10:00 着は取れない率が高い。
//   電車（新河岸駅まで 1.4km 歩く）・路線バス・シェアサイクルのどれもが出る
//   出発は寺尾公民館まで歩いて 270m ほどの地点（ほかのバス停より 80m 以上近いので、乗るバス停は寺尾公民館のまま）
const DEFAULT = { O: "291", pt: [139.51103, 35.88478], H: "1121101257900" };

// addr.json（1e-5 度の差）→ 経度・緯度の配列
function unpackAddr(a) {
  const lon = new Float64Array(a.x.length), lat = new Float64Array(a.y.length);
  for (let i = 0, x = 0, y = 0; i < a.x.length; i++) { x += a.x[i]; y += a.y[i]; lon[i] = x / 1e5; lat[i] = y / 1e5; }
  return { n: a.n, i: a.i, c: a.c, h: a.h, lon, lat };
}
async function main() {
  const get = (p) => fetch(p).then((r) => r.ok ? r.json() : null);
  const [base, rail, bus, bike, walk, spots, geom, foot, addr] = await Promise.all(["base", "rail", "bus", "bike", "walk", "spots", "geom", "foot", "addr"].map((f) => get(`data/${f}.json${VER}`)));
  Object.assign(S, { base, rail, bus, bike, walk, spots, geom });
  HOL = new Set(base.holidays);
  alt = new Alt({ base, rail, bus, bike, walk, spots });
  S.dist = new Engine.District({ districts: { 2: { stops: base.order, drive: base.drive } }, service: base.service }, "2");
  worker = new Worker("risk.js" + VER);
  const wx = loadWeather().then(() => { renderScale(); if (!$("sec2").hidden && S.agg) { renderCal(); syncWhen(); } });
  S.foot = foot ? new FootNet.Foot(foot) : null;
  S.addr = addr && unpackAddr(addr);
  S.O = DEFAULT.O; S.H = DEFAULT.H; S.pt = DEFAULT.pt; S.ptName = addrOf(...DEFAULT.pt);
  if (!computeX()) { S.pt = null; S.useX = false; S.O = DEFAULT.O; }
  fillForm();
  $("from").onchange = () => setO($("from").value);
  $("to").onchange = () => setH($("to").value);
  $("f1").onsubmit = (e) => { e.preventDefault(); search(); };
  $("time").onclick = () => $("pop").hidden || $("pop").dataset.kind !== "time" ? openTimePop() : closePop();
  $("go2").onclick = () => results();
  $("pop-close").onclick = closePop;
  $("map-close").onclick = closeMapView;
  document.querySelectorAll(".fld-map").forEach((b) => b.onclick = (e) => { e.preventDefault(); openMapView(b.dataset.pick); });
  addEventListener("popstate", () => { if ($("mapwrap").classList.contains("open")) hideMapView(); });
  matchMedia("(max-width: 900px)").addEventListener("change", (e) => {
    if (!e.matches && $("mapwrap").classList.contains("open")) closeMapView();
    if (map) { map.resize(); if (mapShown()) S.coords && S.coords.length ? fitRoute() : fitArea(); }
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closePop(); });
  for (const id of ["stops", "hosps", "stations", "poles", "ports"]) $("ly-" + id).onchange = (e) => map && map.setLayoutProperty(id, "visibility", e.target.checked ? "visible" : "none");
  map = await buildMap();
  drawRoute(); fitArea();
  await wx;
  window.S = S; window.map = map; window.alt = alt; window.READY = true;
}
main();
