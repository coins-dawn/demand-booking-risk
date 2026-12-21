// 地図で置いた地点から歩く道（画面の中で計算する。地点はどこへも送らない）
//   data/foot.json（scripts/build_foot.py。OpenStreetMap の歩ける道、ODbL）のグラフで、地点からの道のりを Dijkstra で求める。
//   地点も目的地（停留所・駅・バス停・ポート）も、いちばん近い道の上の点に吸いつけ、そこまではまっすぐ歩くとみなす
(function (root) {
  const KX = 111320 * Math.cos(35.88 * Math.PI / 180), KY = 110540;

  class Foot {
    constructor(J) {
      const n = J.x.length, m = J.e.length / 3;
      this.n = n; this.m = m;
      this.X = new Float64Array(n); this.Y = new Float64Array(n);
      let x = 0, y = 0;
      for (let i = 0; i < n; i++) { x += J.x[i]; y += J.y[i]; this.X[i] = x / 1e5; this.Y[i] = y / 1e5; }
      this.A = new Int32Array(m); this.B = new Int32Array(m); this.L = new Float64Array(m);
      for (let k = 0; k < m; k++) { this.A[k] = J.e[3 * k]; this.B[k] = J.e[3 * k + 1]; this.L[k] = J.e[3 * k + 2] / 10; }
      // 道のあいだの形の点（絶対座標に戻す）
      this.g0 = new Int32Array(m + 1);
      for (let k = 0; k < m; k++) this.g0[k + 1] = this.g0[k] + J.gn[k];
      this.GX = new Float64Array(J.gx.length); this.GY = new Float64Array(J.gy.length);
      for (let k = 0; k < m; k++) {
        let px = Math.round(this.X[this.A[k]] * 1e5), py = Math.round(this.Y[this.A[k]] * 1e5);
        for (let j = this.g0[k]; j < this.g0[k + 1]; j++) { px += J.gx[j]; py += J.gy[j]; this.GX[j] = px / 1e5; this.GY[j] = py / 1e5; }
      }
      // 点ごとの道（CSR）
      const deg = new Int32Array(n + 1);
      for (let k = 0; k < m; k++) { deg[this.A[k] + 1]++; deg[this.B[k] + 1]++; }
      for (let i = 0; i < n; i++) deg[i + 1] += deg[i];
      this.off = deg; this.adj = new Int32Array(deg[n]);
      const p = deg.slice(0, n);
      for (let k = 0; k < m; k++) { this.adj[p[this.A[k]]++] = k; this.adj[p[this.B[k]]++] = k; }
      this.t = {};
      for (const [key, [e, dm, off]] of Object.entries(J.t)) this.t[key] = { e, along: dm / 10, off };
    }
    // 道 k の形（a → b）
    pts(k) {
      const out = [[this.X[this.A[k]], this.Y[this.A[k]]]];
      for (let j = this.g0[k]; j < this.g0[k + 1]; j++) out.push([this.GX[j], this.GY[j]]);
      out.push([this.X[this.B[k]], this.Y[this.B[k]]]);
      return out;
    }
    // 道 k の、a からの長さ s0 → s1 のところの形（s0 > s1 なら逆向き）
    slice(k, s0, s1) {
      const P = this.pts(k), cum = [0];
      for (let i = 1; i < P.length; i++) cum.push(cum[i - 1] + Math.hypot((P[i][0] - P[i - 1][0]) * KX, (P[i][1] - P[i - 1][1]) * KY));
      const sc = this.L[k] / (cum[cum.length - 1] || 1);   // 長さの丸めのずれをならす
      const at = (s) => {
        s /= sc;
        for (let i = 1; i < P.length; i++) if (cum[i] >= s) {
          const t = (s - cum[i - 1]) / ((cum[i] - cum[i - 1]) || 1);
          return { i, p: [P[i - 1][0] + t * (P[i][0] - P[i - 1][0]), P[i - 1][1] + t * (P[i][1] - P[i - 1][1])] };
        }
        return { i: P.length - 1, p: P[P.length - 1] };
      };
      const rev = s0 > s1, a = at(Math.min(s0, s1)), b = at(Math.max(s0, s1));
      const out = [a.p, ...P.slice(a.i, b.i), b.p];
      return rev ? out.reverse() : out;
    }
    // 地点（経度・緯度）にいちばん近い道の上の点
    snap(lon, lat) {
      let best = null;
      for (let k = 0; k < this.m; k++) {
        const ax = this.X[this.A[k]], ay = this.Y[this.A[k]];
        if (Math.abs(ax - lon) > 0.02 || Math.abs(ay - lat) > 0.015) continue;   // 遠い道は見ない（道は長くても 1km あまり）
        const P = this.pts(k);
        let cum = 0;
        for (let i = 0; i + 1 < P.length; i++) {
          const dx = (P[i + 1][0] - P[i][0]) * KX, dy = (P[i + 1][1] - P[i][1]) * KY, L2 = dx * dx + dy * dy || 1e-9;
          const px = (lon - P[i][0]) * KX, py = (lat - P[i][1]) * KY;
          const t = Math.max(0, Math.min(1, (px * dx + py * dy) / L2));
          const d = (px - t * dx) ** 2 + (py - t * dy) ** 2;
          if (!best || d < best.d) best = { d, e: k, along: cum + t * Math.sqrt(L2) };
          cum += Math.sqrt(L2);
        }
      }
      if (!best) return null;
      best.along = Math.min(best.along, this.L[best.e]);
      return { e: best.e, along: best.along, off: Math.sqrt(best.d) };
    }
    // 地点から cut m までの道のりを広げる。返り値の to(key) で、目的地までの { m, line } を得る
    from(lon, lat, cut) {
      const s = this.snap(lon, lat);
      if (!s) return null;
      const n = this.n, d = new Float64Array(n).fill(Infinity), via = new Int32Array(n).fill(-1);
      const heap = [];
      const push = (v, i) => {
        heap.push([v, i]);
        for (let c = heap.length - 1; c;) { const p = (c - 1) >> 1; if (heap[p][0] <= heap[c][0]) break; [heap[p], heap[c]] = [heap[c], heap[p]]; c = p; }
      };
      const pop = () => {
        const top = heap[0], last = heap.pop();
        if (heap.length) {
          heap[0] = last;
          for (let c = 0; ;) {
            const l = 2 * c + 1, r = l + 1; let m = c;
            if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
            if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
            if (m === c) break;
            [heap[m], heap[c]] = [heap[c], heap[m]]; c = m;
          }
        }
        return top;
      };
      const a0 = this.A[s.e], b0 = this.B[s.e];
      d[a0] = s.along; push(s.along, a0);
      if (this.L[s.e] - s.along < d[b0]) { d[b0] = this.L[s.e] - s.along; push(d[b0], b0); }
      while (heap.length) {
        const [du, u] = pop();
        if (du > d[u]) continue;
        if (du > cut) break;
        for (let j = this.off[u]; j < this.off[u + 1]; j++) {
          const k = this.adj[j], v = this.A[k] === u ? this.B[k] : this.A[k], nd = du + this.L[k];
          if (nd < d[v]) { d[v] = nd; via[v] = k; push(nd, v); }
        }
      }
      const self = this, at = [lon, lat];
      const back = (node) => {   // 地点の道の端 → node までの道の並び
        const es = [];
        for (let v = node, g = 0; via[v] >= 0 && g < 100000; g++) { const k = via[v]; es.push([k, v]); v = this.A[k] === v ? this.B[k] : this.A[k]; }
        return es.reverse();
      };
      return {
        snap: s,
        // key: "s<停留所>" | "r<駅>" | "b<バス停>" | "c<ポート>"、pos: 目的地の [経度, 緯度]
        to(key, pos) {
          const T = self.t[key];
          if (!T) return null;
          let best;
          if (T.e === s.e) best = { m: Math.abs(T.along - s.along), same: true };
          for (const [node, rest] of [[self.A[T.e], T.along], [self.B[T.e], self.L[T.e] - T.along]]) {
            const v = d[node] + rest;
            if (!best || v < best.m) best = { m: v, node };
          }
          if (!isFinite(best.m)) return null;
          const m = s.off + best.m + T.off;
          if (m > cut + 200) return null;
          return {
            m,
            line() {
              if (best.same) return [at, ...self.slice(s.e, s.along, T.along), pos];
              const es = back(best.node), out = [at];
              // 地点の道を、出た端まで
              const first = es.length ? (self.A[es[0][0]] === es[0][1] ? self.B[es[0][0]] : self.A[es[0][0]]) : best.node;
              out.push(...self.slice(s.e, s.along, first === self.A[s.e] ? 0 : self.L[s.e]));
              for (const [k, v] of es) { const P = self.pts(k); out.push(...(self.B[k] === v ? P : P.reverse())); }
              out.push(...self.slice(T.e, best.node === self.A[T.e] ? 0 : self.L[T.e], T.along), pos);
              return out;
            },
          };
        },
      };
    }
  }

  const api = { Foot };
  if (typeof module !== "undefined") module.exports = api; else root.FootNet = api;
})(this);
