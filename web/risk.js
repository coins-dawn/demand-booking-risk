// 予約の取れない率を計算する（Web Worker）
//   かわまるの乗降実績の 1 日ずつについて、その日の予約をすべて受け付け直した運行表（＝予約が出そろった後）をつくり、
//   そこへ「乗る停留所 p → 病院の近くの停留所 q、締め切り dl までに着く（dl の 30 分前〜dl）」を差し込めるかを見る。
//   差し込めなかった日の割合が「取れない率」。到着の時刻ごと・実績の日ごとに 0/1 を返す（集計は画面の側）
importScripts("engine.js" + self.location.search);   // 画面と同じ版の engine.js
let D = null, plans = null;
const ready = fetch("data/base.json" + self.location.search).then((r) => r.json()).then((B) => {
  D = new Engine.District({ districts: { 2: { stops: B.order, drive: B.drive } }, service: B.service }, "2");
  plans = B.hist.days.map((d) => D.replay(d.r).plan);
  postMessage({ type: "ready", days: plans.length });
});

onmessage = async (e) => {
  await ready;
  const { id, p, q, walk, slots } = e.data;
  const solo = Engine.SVC_P + D.drive(D.ix[p], D.ix[q]);
  const n = plans.length, out = new Uint8Array(slots.length * n);
  slots.forEach((T, si) => {
    const dl = T - walk, l = dl - solo;
    for (let di = 0; di < n; di++) {
      if (l < D.open) { out[si * n + di] = 255; continue; }   // 運行の前
      const r = D.makeReq({ id: "U", p, d: q, t: l, e: Math.max(D.open, l - 1800), l, dl, pax: 1, user: true, fixed: true });
      out[si * n + di] = D.insert(plans[di], r) ? 0 : 1;
    }
    postMessage({ type: "progress", id, done: si + 1, of: slots.length });
  });
  postMessage({ type: "result", id, solo, fails: out }, [out.buffer]);
};
