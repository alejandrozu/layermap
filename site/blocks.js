/* Layermap city blocks: cut an area into blocks along the centre lines (medians) of its streets, paths and rail lines.
 *
 * build(input) → { arcs, blocks, stats }
 *   input.rings  the area's own rings, each [lon, lat, lon, lat, …] (outer rings and holes, any order)
 *   input.lines  [{ c: [lon, lat, …], n: name, k: 's' street | 'p' path | 'r' rail or river }] centre lines
 *   input.blds   [x0, y0, x1, y1, …] building bounding boxes (lon/lat), used to share out the population
 * Output arcs are [lon, lat, …] arrays shared by the two blocks on either side (TopoJSON-style: a ring lists arc
 * indices, ~i for an arc used backwards). Every block: { rings: [[arc, …], …] (outer first), m2, pt: [lon, lat],
 * names, w } where w is the summed footprint (m²) of the buildings whose centre falls in it.
 *
 * How:
 *  1. project to metres; node every segment at every crossing (a grid keeps it fast); snap to 1 cm; drop dead ends;
 *     trace the faces of the planar graph; keep those inside the area.
 *  2. a long thin face with no buildings between two different streets is the median of a divided street: its
 *     centre line is added and step 1 runs again, so each half can go to the block on its own side.
 *  3. thin building-free strips (street ↔ sidewalk, medians' halves, the gap between a street and the area's own
 *     simplified border) and tiny faces (traffic islands) are folded into a neighbour, preferring to cross paths and
 *     medians over streets, so blocks reach the centre line of every street around them.
 *  4. trace each block's outline and cut it into arcs shared with the block next door.
 * Runs in a Web Worker when loaded as one; also usable directly (and from Node for tests).
 */
(function (root) {
  'use strict';

  const MEDIAN = -2, BORDER = -1, BORDER_ONLY = -9; // edge sources other than a line index

  function build(inp) {
    const rings = inp.rings || [], lines = inp.lines || [], blds = inp.blds || [];
    const minArea = inp.minArea || 250;   // smaller faces are traffic islands and corners
    const stripW = inp.stripW || 25;      // building-free faces thinner than this (m) are street space
    const minW = inp.minW || 8;           // any face thinner than this is a sliver

    /* ---------- projection (local equirectangular, metres) ---------- */
    let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
    for (const r of rings) for (let i = 0; i < r.length; i += 2) {
      if (r[i] < bx0) bx0 = r[i]; if (r[i] > bx1) bx1 = r[i]; if (r[i + 1] < by0) by0 = r[i + 1]; if (r[i + 1] > by1) by1 = r[i + 1];
    }
    if (!(bx1 > bx0)) return { arcs: [], blocks: [], stats: {} };
    const lon0 = (bx0 + bx1) / 2, lat0 = (by0 + by1) / 2;
    const kx = 111320 * Math.cos(lat0 * Math.PI / 180), ky = 110574;
    const PX = lon => (lon - lon0) * kx, PY = lat => (lat - lat0) * ky;
    const pad = 40;
    const X0 = PX(bx0) - pad, X1 = PX(bx1) + pad, Y0 = PY(by0) - pad, Y1 = PY(by1) + pad;

    /* ---------- input segments ---------- */
    const segs = []; // x0, y0, x1, y1, src
    const addSeg = (x0, y0, x1, y1, src) => {
      if (x0 === x1 && y0 === y1) return;
      if ((x0 < X0 && x1 < X0) || (x0 > X1 && x1 > X1) || (y0 < Y0 && y1 < Y0) || (y0 > Y1 && y1 > Y1)) return;
      segs.push(x0, y0, x1, y1, src);
    };
    const pring = [];
    for (const r of rings) {
      const n = r.length / 2, pr = new Float64Array(r.length);
      for (let i = 0; i < n; i++) { pr[2 * i] = PX(r[2 * i]); pr[2 * i + 1] = PY(r[2 * i + 1]); }
      pring.push(pr);
      for (let i = 0; i < n; i++) { const j = (i + 1) % n; addSeg(pr[2 * i], pr[2 * i + 1], pr[2 * j], pr[2 * j + 1], BORDER); }
    }
    lines.forEach((ln, li) => { const c = ln.c; for (let i = 2; i < c.length; i += 2) addSeg(PX(c[i - 2]), PY(c[i - 1]), PX(c[i]), PY(c[i + 1]), li); });
    const bc = []; // building centres + footprint (projected)
    for (let i = 0; i + 3 < blds.length; i += 4) {
      const ax = PX(blds[i]), ay = PY(blds[i + 1]), bx = PX(blds[i + 2]), by = PY(blds[i + 3]);
      bc.push((ax + bx) / 2, (ay + by) / 2, Math.max(1, Math.abs((bx - ax) * (by - ay))));
    }

    /* ---------- geometry helpers ---------- */
    const inRing = (r, x, y) => {
      let c = false; const n = r.length / 2;
      for (let i = 0, j = n - 1; i < n; j = i++) {
        const xi = r[2 * i], yi = r[2 * i + 1], xj = r[2 * j], yj = r[2 * j + 1];
        if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c;
      }
      return c;
    };
    const inRings = (rs, x, y) => { let c = false; for (const r of rs) if (inRing(r, x, y)) c = !c; return c; };
    // a point well inside (even-odd) rings: the middle of the widest span along a few horizontal lines
    const insidePoint = (rs, bb) => {
      let best = null, bw = -1;
      for (const f of [0.5, 0.3, 0.7, 0.15, 0.85, 0.42, 0.58]) {
        const y = bb[1] + (bb[3] - bb[1]) * f + 1e-7, xs = [];
        for (const r of rs) {
          const n = r.length / 2;
          for (let i = 0, j = n - 1; i < n; j = i++) {
            const yi = r[2 * i + 1], yj = r[2 * j + 1];
            if ((yi > y) !== (yj > y)) xs.push(r[2 * i] + (r[2 * j] - r[2 * i]) * (y - yi) / (yj - yi));
          }
        }
        xs.sort((a, b) => a - b);
        for (let i = 0; i + 1 < xs.length; i += 2) if (xs[i + 1] - xs[i] > bw) { bw = xs[i + 1] - xs[i]; best = [(xs[i] + xs[i + 1]) / 2, y]; }
        if (bw > 30) break;
      }
      return best;
    };

    /* ---------- one planar graph with its faces ---------- */
    function planar(S) {
      const NS = S.length / 5;
      const G = 60, gw = Math.ceil((X1 - X0) / G) + 1, gh = Math.ceil((Y1 - Y0) / G) + 1;
      const cellOf = (x, y) => Math.min(gw - 1, Math.max(0, Math.floor((x - X0) / G))) + gw * Math.min(gh - 1, Math.max(0, Math.floor((y - Y0) / G)));
      const cells = new Map();
      for (let s = 0; s < NS; s++) {
        const o = 5 * s, ax = Math.min(S[o], S[o + 2]), bx = Math.max(S[o], S[o + 2]), ay = Math.min(S[o + 1], S[o + 3]), by = Math.max(S[o + 1], S[o + 3]);
        const cx0 = Math.max(0, Math.floor((ax - X0) / G)), cx1 = Math.min(gw - 1, Math.floor((bx - X0) / G));
        const cy0 = Math.max(0, Math.floor((ay - Y0) / G)), cy1 = Math.min(gh - 1, Math.floor((by - Y0) / G));
        for (let cy = cy0; cy <= cy1; cy++) for (let cx = cx0; cx <= cx1; cx++) { const k = cx + gw * cy; let l = cells.get(k); if (!l) cells.set(k, l = []); l.push(s); }
      }
      const splits = new Map();
      const addSplit = (s, t) => { let a = splits.get(s); if (!a) splits.set(s, a = []); a.push(t); };
      const TOL = 0.01; // metres
      for (const [ck, l] of cells) {
        for (let a = 0; a < l.length; a++) {
          const i = l[a], oi = 5 * i, px = S[oi], py = S[oi + 1], rx = S[oi + 2] - px, ry = S[oi + 3] - py, li = Math.hypot(rx, ry);
          for (let b = a + 1; b < l.length; b++) {
            const j = l[b], oj = 5 * j, qx = S[oj], qy = S[oj + 1], sx = S[oj + 2] - qx, sy = S[oj + 3] - qy, lj = Math.hypot(sx, sy);
            if (Math.max(px, px + rx) < Math.min(qx, qx + sx) - TOL || Math.max(qx, qx + sx) < Math.min(px, px + rx) - TOL ||
              Math.max(py, py + ry) < Math.min(qy, qy + sy) - TOL || Math.max(qy, qy + sy) < Math.min(py, py + ry) - TOL) continue;
            const den = rx * sy - ry * sx, wx = qx - px, wy = qy - py;
            if (Math.abs(den) > 1e-9 * li * lj) {
              const t = (wx * sy - wy * sx) / den, u = (wx * ry - wy * rx) / den, et = TOL / li, eu = TOL / lj;
              if (t < -et || t > 1 + et || u < -eu || u > 1 + eu) continue;
              if (cellOf(px + t * rx, py + t * ry) !== ck) continue; // each crossing is handled in the one cell that holds it
              if (t > et && t < 1 - et) addSplit(i, t);
              if (u > eu && u < 1 - eu) addSplit(j, u);
            } else {
              if (Math.abs(wx * ry - wy * rx) / li > TOL) continue; // parallel, not on one line
              const ends = [[i, px, py, rx, ry, li, qx, qy], [i, px, py, rx, ry, li, qx + sx, qy + sy], [j, qx, qy, sx, sy, lj, px, py], [j, qx, qy, sx, sy, lj, px + rx, py + ry]];
              for (const [s, ox, oy, dx, dy, L, ex, ey] of ends) {
                const t = ((ex - ox) * dx + (ey - oy) * dy) / (L * L);
                if (t > TOL / L && t < 1 - TOL / L && cellOf(ex, ey) === ck) addSplit(s, t);
              }
            }
          }
        }
      }
      // vertices snapped to 1 cm; edges deduplicated, remembering their source (line, border, median)
      const vkey = new Map(), VX = [], VY = [];
      const vid = (x, y) => {
        const ix = Math.round(x * 100), iy = Math.round(y * 100), k = (ix + 16777216) * 33554432 + (iy + 16777216);
        let v = vkey.get(k); if (v === undefined) { v = VX.length; vkey.set(k, v); VX.push(ix / 100); VY.push(iy / 100); }
        return v;
      };
      const ekey = new Map(), EA = [], EB = [], ES = [];
      const addEdge = (a, b, src) => {
        if (a === b) return;
        const k = a < b ? a * 4294967296 + b : b * 4294967296 + a;
        const e = ekey.get(k);
        if (e === undefined) { ekey.set(k, EA.length); EA.push(a); EB.push(b); ES.push(src === BORDER ? BORDER_ONLY : src); return; }
        if (src >= 0 && (ES[e] === BORDER_ONLY || ES[e] === MEDIAN)) ES[e] = src; // a line along the border names it
      };
      for (let s = 0; s < NS; s++) {
        const o = 5 * s, ts = splits.get(s), px = S[o], py = S[o + 1], rx = S[o + 2] - px, ry = S[o + 3] - py, src = S[o + 4];
        if (!ts) { addEdge(vid(px, py), vid(S[o + 2], S[o + 3]), src); continue; }
        ts.sort((a, b) => a - b);
        let prev = vid(px, py);
        for (const t of ts) { const v = vid(px + t * rx, py + t * ry); addEdge(prev, v, src); prev = v; }
        addEdge(prev, vid(S[o + 2], S[o + 3]), src);
      }
      const NE = EA.length, NV = VX.length;
      const elen = e => Math.hypot(VX[EA[e]] - VX[EB[e]], VY[EA[e]] - VY[EB[e]]);
      // kind of an edge: 's' street, 'p' path, 'r' rail/river, 'm' median, 'b' border only
      const kind = e => ES[e] >= 0 ? (lines[ES[e]].k || 's') : ES[e] === MEDIAN ? 'm' : 'b';
      // dead ends
      const deg = new Int32Array(NV), alive = new Uint8Array(NE).fill(1), adj = Array.from({ length: NV }, () => []);
      for (let e = 0; e < NE; e++) { deg[EA[e]]++; deg[EB[e]]++; adj[EA[e]].push(e); adj[EB[e]].push(e); }
      const q = []; for (let v = 0; v < NV; v++) if (deg[v] === 1) q.push(v);
      while (q.length) {
        const v = q.pop(); if (deg[v] !== 1) continue;
        for (const e of adj[v]) if (alive[e]) { alive[e] = 0; deg[v]--; const w = EA[e] === v ? EB[e] : EA[e]; if (--deg[w] === 1) q.push(w); break; }
      }
      // half-edges around each vertex, by angle
      const org = h => (h & 1) ? EB[h >> 1] : EA[h >> 1], dst = h => (h & 1) ? EA[h >> 1] : EB[h >> 1];
      const out = Array.from({ length: NV }, () => []);
      for (let e = 0; e < NE; e++) if (alive[e]) { out[EA[e]].push(2 * e); out[EB[e]].push(2 * e + 1); }
      const pos = new Int32Array(2 * NE);
      for (let v = 0; v < NV; v++) {
        const o = out[v]; if (!o.length) continue;
        const ang = new Map(o.map(h => [h, Math.atan2(VY[dst(h)] - VY[v], VX[dst(h)] - VX[v])]));
        o.sort((a, b) => ang.get(a) - ang.get(b));
        o.forEach((h, i) => { pos[h] = i; });
      }
      // the next half-edge around the face on the left: at the target, the one just clockwise of the way back
      const next = h => { const v = dst(h), o = out[v]; return o[(pos[h ^ 1] - 1 + o.length) % o.length]; };
      // faces (counter-clockwise = bounded)
      const face = new Int32Array(2 * NE).fill(-1), faces = [];
      for (let e = 0; e < NE; e++) if (alive[e]) for (const h0 of [2 * e, 2 * e + 1]) {
        if (face[h0] !== -1) continue;
        const hs = [], fi = faces.length; let h = h0, A = 0, guard = 0, fx0 = Infinity, fy0 = Infinity, fx1 = -Infinity, fy1 = -Infinity;
        do {
          face[h] = fi; hs.push(h);
          const a = org(h), b = dst(h);
          A += VX[a] * VY[b] - VX[b] * VY[a];
          if (VX[a] < fx0) fx0 = VX[a]; if (VX[a] > fx1) fx1 = VX[a]; if (VY[a] < fy0) fy0 = VY[a]; if (VY[a] > fy1) fy1 = VY[a];
          h = next(h);
        } while (h !== h0 && ++guard < 2e6);
        faces.push({ hs, area: A / 2, bb: [fx0, fy0, fx1, fy1], holes: [] });
      }
      const ringPts = hs => { const r = new Float64Array(hs.length * 2); hs.forEach((h, i) => { const v = org(h); r[2 * i] = VX[v]; r[2 * i + 1] = VY[v]; }); return r; };
      const pts = f => f.pts || (f.pts = ringPts(f.hs));
      // islands: a separate piece of network inside a face makes a hole in it
      const posF = [], holeHost = new Int32Array(faces.length).fill(-1);
      faces.forEach((f, i) => { if (f.area > 0) posF.push(i); });
      faces.forEach((f, ni) => {
        if (f.area > 0) return;
        const vs = new Set(f.hs.map(org)), v = org(f.hs[0]), x = VX[v], y = VY[v];
        let host = -1, ha = Infinity;
        for (const pi of posF) {
          const p = faces[pi];
          if (p.area >= ha || x <= p.bb[0] || x >= p.bb[2] || y <= p.bb[1] || y >= p.bb[3]) continue;
          if (!inRing(pts(p), x, y)) continue;
          if (p.hs.some(h => vs.has(org(h)))) continue; // its own component
          host = pi; ha = p.area;
        }
        if (host >= 0) { faces[host].holes.push(ni); holeHost[ni] = host; }
      });
      // inside the area?, size, buildings
      const inside = new Uint8Array(faces.length), fGrid = new Map(), FG = 80;
      for (const pi of posF) {
        const f = faces[pi], rs = [pts(f), ...f.holes.map(h => pts(faces[h]))];
        const p = insidePoint(rs, f.bb);
        if (!p || !inRings(pring, p[0], p[1])) continue;
        inside[pi] = 1; f.rs = rs;
        f.m2 = f.area + f.holes.reduce((s, h) => s + faces[h].area, 0);
        let P = 0; for (const h of f.hs) P += elen(h >> 1); f.per = P;
        f.w = 0; f.nb = 0;
        for (let gx = Math.floor(f.bb[0] / FG); gx <= Math.floor(f.bb[2] / FG); gx++) for (let gy = Math.floor(f.bb[1] / FG); gy <= Math.floor(f.bb[3] / FG); gy++) {
          const k = gx + ',' + gy; let l = fGrid.get(k); if (!l) fGrid.set(k, l = []); l.push(pi);
        }
      }
      for (let i = 0; i < bc.length; i += 3) {
        const x = bc[i], y = bc[i + 1], l = fGrid.get(Math.floor(x / FG) + ',' + Math.floor(y / FG)); if (!l) continue;
        for (const fi of l) { const f = faces[fi]; if (x < f.bb[0] || x > f.bb[2] || y < f.bb[1] || y > f.bb[3] || !inRings(f.rs, x, y)) continue; f.w += bc[i + 2]; f.nb++; break; }
      }
      // the face (inside the area) on the other side of a half-edge; an island's outline counts as the face around it
      const across = h => { let f = face[h ^ 1]; if (f >= 0 && holeHost[f] >= 0) f = holeHost[f]; return f >= 0 && inside[f] ? f : -1; };
      return { VX, VY, EA, EB, ES, NE, org, dst, next, face, faces, posF, inside, holeHost, elen, kind, across, ringPts };
    }

    const thinness = (m2, per) => 2 * m2 / per; // ≈ width of a long strip
    const isSpace = (m2, per, nb) => {
      const w = thinness(m2, per);
      return m2 < minArea || w < minW || (nb === 0 && w < stripW && per / 2 > 3.5 * w);
    };

    /* ---------- pass 1: the medians of divided streets ---------- */
    let g = planar(segs);
    const medianLines = [];
    for (const fi of g.posF) {
      if (!g.inside[fi]) continue;
      const f = g.faces[fi];
      if (f.nb || f.m2 < minArea || thinness(f.m2, f.per) >= stripW || f.per / 2 < 3.5 * thinness(f.m2, f.per)) continue;
      // runs of the ring with the same face across
      const hs = f.hs, n = hs.length, runs = [];
      for (let i = 0; i < n; i++) {
        const a = g.across(hs[i]), k = g.kind(hs[i] >> 1), L = g.elen(hs[i] >> 1), r = runs[runs.length - 1];
        if (r && r.a === a) { r.hs.push(i); r.L += L; r.k[k] = (r.k[k] || 0) + L; }
        else runs.push({ a, hs: [i], L, k: { [k]: L } });
      }
      if (runs.length > 1 && runs[0].a === runs[runs.length - 1].a) {
        const r0 = runs.shift(), rl = runs[runs.length - 1];
        rl.hs.push(...r0.hs); rl.L += r0.L; for (const k in r0.k) rl.k[k] = (rl.k[k] || 0) + r0.k[k];
      }
      if (runs.length < 2) continue;
      const by = [...runs].sort((a, b) => b.L - a.L), R1 = by[0], R2 = by[1];
      const street = r => (r.k.s || 0) > 0.6 * r.L;
      if (R1.a < 0 || R2.a < 0 || R1.a === R2.a || !street(R1) || !street(R2) || R1.L + R2.L < 0.7 * f.per) continue;
      const side = r => { const p = []; for (const i of r.hs) { const v = g.org(hs[i]); p.push(g.VX[v], g.VY[v]); } const v = g.dst(hs[r.hs[r.hs.length - 1]]); p.push(g.VX[v], g.VY[v]); return p; };
      const A = side(R1), B = side(R2);
      const near = (P, x, y) => { // closest point on polyline P
        let bd = Infinity, bx = P[0], byy = P[1];
        for (let i = 2; i < P.length; i += 2) {
          const x0 = P[i - 2], y0 = P[i - 1], dx = P[i] - x0, dy = P[i + 1] - y0, L2 = dx * dx + dy * dy;
          const t = L2 ? Math.max(0, Math.min(1, ((x - x0) * dx + (y - y0) * dy) / L2)) : 0, ex = x0 + t * dx, ey = y0 + t * dy, d = (ex - x) * (ex - x) + (ey - y) * (ey - y);
          if (d < bd) { bd = d; bx = ex; byy = ey; }
        }
        return [bx, byy];
      };
      // the end caps (ring parts between the two sides): the centre line has to land exactly on them
      const capPts = (from, to) => { const p = []; let i = from, guard = 0; while (guard++ <= n) { const v = g.org(hs[i]); p.push(g.VX[v], g.VY[v]); if (i === to) break; i = (i + 1) % n; } return p; };
      const i1s = R1.hs[0], i1e = R1.hs[R1.hs.length - 1], i2s = R2.hs[0], i2e = R2.hs[R2.hs.length - 1];
      const capA = capPts((i1e + 1) % n, i2s), capB = capPts((i2e + 1) % n, i1s);
      const ax = A[0], ay = A[1], bxe = B[B.length - 2], bye = B[B.length - 1], aex = A[A.length - 2], aey = A[A.length - 1];
      const mid = [];
      const s0 = near(capB.length >= 4 ? capB : [bxe, bye, ax, ay], (ax + bxe) / 2, (ay + bye) / 2);
      mid.push(s0[0], s0[1]);
      // walk side A every ~8 m; the centre line runs halfway to side B
      for (let i = 2; i < A.length; i += 2) {
        const x0 = A[i - 2], y0 = A[i - 1], L = Math.hypot(A[i] - x0, A[i + 1] - y0), steps = Math.max(1, Math.round(L / 8));
        for (let s = 1; s <= steps; s++) {
          if (i === A.length - 2 && s === steps) break;
          const x = x0 + (A[i] - x0) * s / steps, y = y0 + (A[i + 1] - y0) * s / steps, o = near(B, x, y);
          mid.push((x + o[0]) / 2, (y + o[1]) / 2);
        }
      }
      const s1 = near(capA.length >= 4 ? capA : [aex, aey, B[0], B[1]], (aex + B[0]) / 2, (aey + B[1]) / 2);
      mid.push(s1[0], s1[1]);
      medianLines.push(mid);
    }
    if (medianLines.length) {
      const S2 = segs.slice();
      for (const m of medianLines) for (let i = 2; i < m.length; i += 2) if (m[i - 2] !== m[i] || m[i - 1] !== m[i + 1]) S2.push(m[i - 2], m[i - 1], m[i], m[i + 1], MEDIAN);
      g = planar(S2);
    }

    /* ---------- pass 2: fold street space into the blocks ---------- */
    const { faces, inside, across, kind, elen, next, org, dst, VX, VY, EA, EB, ES } = g;
    const N = faces.length, grp = new Int32Array(N).map((_, i) => i);
    const find = i => { while (grp[i] !== i) { grp[i] = grp[grp[i]]; i = grp[i]; } return i; };
    // crossing a path or a line along the border is free; crossing a street, rail line or river (the real edge of a
    // block) only for faces with nowhere else to go; a median's centre line is never crossed, so each half of it
    // joins the block on its own side
    const W = { p: 1, b: 1, s: 0.05, r: 0.05, m: 0 };
    const st = new Map(); // group → { m2, per, w, nb, aw: Map(group → weighted shared length), al: Map(group → shared length) }
    for (const fi of g.posF) if (inside[fi]) {
      const f = faces[fi], aw = new Map(), al = new Map();
      const add = (o, h) => { if (o < 0 || o === fi) return; const L = elen(h >> 1); aw.set(o, (aw.get(o) || 0) + L * W[kind(h >> 1)]); al.set(o, (al.get(o) || 0) + L); };
      for (const h of f.hs) add(across(h), h);
      for (const ho of f.holes) for (const h of faces[ho].hs) { const o = g.face[h ^ 1]; add(o >= 0 && inside[o] ? o : -1, h); }
      st.set(fi, { m2: f.m2, per: f.per, w: f.w, nb: f.nb, aw, al });
    }
    for (let pass = 0; pass < 8; pass++) {
      let changed = 0;
      const order = [...st.keys()].sort((a, b) => st.get(a).m2 - st.get(b).m2);
      for (const a of order) {
        if (find(a) !== a) continue;
        const s = st.get(a); if (!isSpace(s.m2, s.per, s.nb)) continue;
        let best = -1, bl = 0;
        for (const [o, L] of s.aw) { const r = find(o); if (r !== a && L > bl) { bl = L; best = r; } }
        if (best < 0) continue;
        const t = st.get(best);
        let shared = 0; for (const [o, L] of s.al) if (find(o) === best) shared += L;
        grp[a] = best; t.m2 += s.m2; t.per += s.per - 2 * shared; t.w += s.w; t.nb += s.nb;
        for (const [m, key] of [[s.aw, 'aw'], [s.al, 'al']]) for (const [o, L] of m) {
          const r = find(o); if (r === best) continue;
          t[key].set(r, (t[key].get(r) || 0) + L);
          const so = st.get(r); if (so) so[key].set(best, (so[key].get(best) || 0) + L);
        }
        t.aw.delete(a); t.al.delete(a); st.delete(a); changed++;
      }
      if (!changed) break;
    }

    /* ---------- outlines of the blocks ---------- */
    const gOf = h => { let f = g.face[h]; if (f >= 0 && g.holeHost[f] >= 0) f = g.holeHost[f]; return f >= 0 && inside[f] ? find(f) : -1; };
    const groups = new Map();
    for (const fi of g.posF) if (inside[fi]) { const r = find(fi); let o = groups.get(r); if (!o) groups.set(r, o = []); o.push(fi); }
    const ringOfH = new Int32Array(2 * g.NE).fill(-1), blocks = [], gIndex = new Map();
    for (const [r, fs] of groups) {
      const bi = blocks.length; gIndex.set(r, bi);
      const rs = [];
      for (const fi of fs) {
        const f = faces[fi];
        // the face's own edges and the outlines of islands inside it (an island whose pieces joined this block
        // is walked through, not cut out)
        for (const list of [f.hs, ...f.holes.map(ho => faces[ho].hs)]) for (const h0 of list) {
          if (ringOfH[h0] !== -1 || gOf(h0 ^ 1) === r) continue;
          const hs = []; let h = h0, guard = 0;
          do {
            ringOfH[h] = bi; hs.push(h);
            let nx = next(h);
            while (gOf(nx ^ 1) === r && ++guard < 1e6) nx = next(nx ^ 1);
            h = nx;
          } while (h !== h0 && ++guard < 1e6);
          rs.push(hs);
        }
      }
      blocks.push({ r, rs, s: st.get(r) });
    }

    /* ---------- shared arcs ---------- */
    // a ring is cut where the block on its other side changes and at vertices where three or more outline edges meet
    const bdeg = new Map(), seenE = new Set();
    for (const b of blocks) for (const hs of b.rs) for (const h of hs) { const e = h >> 1; if (seenE.has(e)) continue; seenE.add(e); for (const v of [EA[e], EB[e]]) bdeg.set(v, (bdeg.get(v) || 0) + 1); }
    const other = h => { const r = gOf(h ^ 1); return r < 0 ? -1 : gIndex.get(r); };
    const arcOfH = new Map(), arcs = [];
    const r7 = x => Math.round(x * 1e7) / 1e7;
    const LL = v => [r7(VX[v] / kx + lon0), r7(VY[v] / ky + lat0)];
    for (const b of blocks) {
      b.arcRings = [];
      for (const hs of b.rs) {
        const n = hs.length;
        const cut = i => (bdeg.get(org(hs[i])) || 0) > 2 || other(hs[i]) !== other(hs[(i - 1 + n) % n]);
        let start = -1;
        for (let i = 0; i < n; i++) if (cut(i)) { start = i; break; }
        if (start < 0) { let mv = Infinity; for (let i = 0; i < n; i++) if (org(hs[i]) < mv) { mv = org(hs[i]); start = i; } }
        const ring = []; let i = start;
        do {
          const run = [hs[i]]; let j = (i + 1) % n;
          while (j !== start && !cut(j)) { run.push(hs[j]); j = (j + 1) % n; }
          const first = run[0], last = run[run.length - 1], tw = last ^ 1;
          if (arcOfH.has(tw)) ring.push(~arcOfH.get(tw));
          else {
            const p = []; for (const h of run) p.push(...LL(org(h))); p.push(...LL(dst(last)));
            arcOfH.set(first, arcs.length); ring.push(arcs.length); arcs.push(p);
          }
          i = j;
        } while (i !== start);
        b.arcRings.push(ring);
      }
    }

    /* ---------- block attributes ---------- */
    const res = blocks.map(b => {
      const prs = b.rs.map(hs => g.ringPts(hs)), sa = [];
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const r of prs) {
        let A = 0; const n = r.length / 2;
        for (let i = 0, j = n - 1; i < n; j = i++) { A += r[2 * j] * r[2 * i + 1] - r[2 * i] * r[2 * j + 1]; if (r[2 * i] < x0) x0 = r[2 * i]; if (r[2 * i] > x1) x1 = r[2 * i]; if (r[2 * i + 1] < y0) y0 = r[2 * i + 1]; if (r[2 * i + 1] > y1) y1 = r[2 * i + 1]; }
        sa.push(A / 2);
      }
      const ord = sa.map((a, k) => k).sort((a, c) => sa[c] - sa[a]);
      const ip = insidePoint(ord.map(k => prs[k]), [x0, y0, x1, y1]) || [(x0 + x1) / 2, (y0 + y1) / 2];
      const len = new Map();
      for (const hs of b.rs) for (const h of hs) {
        const e = h >> 1; if (ES[e] < 0) continue;
        const nm = lines[ES[e]].n; if (!nm) continue;
        len.set(nm, (len.get(nm) || 0) + elen(e));
      }
      return {
        rings: ord.map(k => b.arcRings[k]), m2: Math.round(b.s.m2), pt: [r7(ip[0] / kx + lon0), r7(ip[1] / ky + lat0)],
        names: [...len].sort((a, c) => c[1] - a[1]).slice(0, 4).map(x => x[0]), w: Math.round(b.s.w)
      };
    });
    return { arcs, blocks: res, stats: { segments: segs.length / 5, medians: medianLines.length, edges: g.NE, faces: N } };
  }

  const api = { build };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.LayerMapBlocks = api;
  // as a Web Worker: one build per message
  if (typeof importScripts === 'function' && typeof document === 'undefined') {
    root.onmessage = ev => {
      const { id, input } = ev.data;
      try { root.postMessage({ id, result: build(input) }); }
      catch (e) { root.postMessage({ id, error: String(e && e.message || e) }); }
    };
  }
})(typeof self !== 'undefined' ? self : globalThis);
