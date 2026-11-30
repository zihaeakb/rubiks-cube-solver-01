// Rubik's Cube solver — Kociemba two-phase, multi-rotation, node-budgeted.
// Written from scratch in this session. Geometry-derived move tables, runtime
// generated pruning tables, deterministic: budgets are node counts, never the
// wall clock; no randomness, no Date, no environment reads for variation.
//
// Input:  /input/<id>/cube.txt (54-letter Kociemba facelet string)
// Output: /output/<id>/solution.txt (space-separated moves, half-turn metric)
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ------------------------------------------------------------------ geometry
// Faces 0..5 = U R F D L B. A facelet is (face, row, col) with row/col as the
// face is seen from outside, U up (F at the bottom of U's picture, F at the
// top of D's). Position is an integer 3-vector; normal is the face's outward
// unit vector. Clockwise turn of a face = rotation by -90 deg about its
// outward axis (right-hand rule).
const FACE_DIR = [[0, 1, 0], [1, 0, 0], [0, 0, 1], [0, -1, 0], [-1, 0, 0], [0, 0, -1]];
const FACE_LETTER = 'URFDLB';

function faceletPos(f, r, c) {
  switch (f) {
    case 0: return [c - 1, 1, r - 1];     // U
    case 1: return [1, 1 - r, 1 - c];     // R
    case 2: return [c - 1, 1 - r, 1];     // F
    case 3: return [c - 1, -1, 1 - r];    // D
    case 4: return [-1, 1 - r, c - 1];    // L
    default: return [1 - c, 1 - r, -1];   // B
  }
}
// Rotate vector v by -90 degrees about unit axis a (integer math).
function rotM90(v, a) {
  // R(v) = -(a x v) + a (a . v)
  const cx = a[1] * v[2] - a[2] * v[1];
  const cy = a[2] * v[0] - a[0] * v[2];
  const cz = a[0] * v[1] - a[1] * v[0];
  const d = a[0] * v[0] + a[1] * v[1] + a[2] * v[2];
  return [-cx + a[0] * d, -cy + a[1] * d, -cz + a[2] * d];
}
// Rotate vector v by +120 degrees about diagonal axis a (a corner slot's
// outward diagonal, entries +-1). Cycles the three coordinate axes; computed
// once per axis via Rodrigues' formula in floats and rounded (exact here).
const _r120cache = {};
function rotP120(v, a) {
  const key = a.join(',');
  let imgs = _r120cache[key];
  if (!imgs) {
    const s = Math.sqrt(3) / 2;
    const au = [a[0] / Math.sqrt(3), a[1] / Math.sqrt(3), a[2] / Math.sqrt(3)]; // unit axis
    imgs = [];
    for (let i = 0; i < 3; i++) {
      const e = [0, 0, 0]; e[i] = 1;
      const cx = au[1] * e[2] - au[2] * e[1];
      const cy = au[2] * e[0] - au[0] * e[2];
      const cz = au[0] * e[1] - au[1] * e[0];
      const d = au[0] * e[0] + au[1] * e[1] + au[2] * e[2];
      imgs.push([
        Math.round(-0.5 * e[0] + s * cx + 1.5 * au[0] * d),
        Math.round(-0.5 * e[1] + s * cy + 1.5 * au[1] * d),
        Math.round(-0.5 * e[2] + s * cz + 1.5 * au[2] * d),
      ]);
    }
    _r120cache[key] = imgs;
  }
  const res = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    res[0] += v[i] * imgs[i][0];
    res[1] += v[i] * imgs[i][1];
    res[2] += v[i] * imgs[i][2];
  }
  return res;
}

const key3 = (v) => v[0] + ',' + v[1] + ',' + v[2];
// facelet index -> {pos, normal}; and (pos,normal) -> index
const FPOS = new Array(54);
const FNORM = new Array(54);
const FIDX = new Map();
for (let f = 0; f < 6; f++) for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
  const i = f * 9 + r * 3 + c;
  FPOS[i] = faceletPos(f, r, c);
  FNORM[i] = FACE_DIR[f];
  FIDX.set(key3(FPOS[i]) + '|' + key3(FNORM[i]), i);
}
// Corner / edge slot positions (Kociemba order).
const CORNER_POS = [[1, 1, 1], [-1, 1, 1], [-1, 1, -1], [1, 1, -1], [1, -1, 1], [-1, -1, 1], [-1, -1, -1], [1, -1, -1]];
const EDGE_POS = [[1, 1, 0], [0, 1, 1], [-1, 1, 0], [0, 1, -1], [1, -1, 0], [0, -1, 1], [-1, -1, 0], [0, -1, -1], [1, 0, 1], [-1, 0, 1], [-1, 0, -1], [1, 0, -1]];
// For each corner slot, its 3 facelet indices in order [U/D facelet, then the
// other two cycled by +120 deg about the slot's outward diagonal].
const CORNER_FACELET = [];
const CORNER_COLOR = [];
for (let i = 0; i < 8; i++) {
  const p = CORNER_POS[i];
  const d0 = [0, p[1], 0]; // U/D direction at this slot
  const d1 = rotP120(d0, p);
  const d2 = rotP120(d1, p);
  const fl = [d0, d1, d2].map((d) => FIDX.get(key3(p) + '|' + key3(d)));
  CORNER_FACELET.push(fl);
  CORNER_COLOR.push(fl.map((idx) => FACE_LETTER[(idx / 9) | 0]).join(''));
}
// For each edge slot, its 2 facelet indices [primary, secondary]; primary is
// the U/D facelet for U/D edges, the F/B facelet for middle edges.
const EDGE_FACELET = [];
const EDGE_COLOR = [];
for (let i = 0; i < 12; i++) {
  const p = EDGE_POS[i];
  const dirs = [];
  for (let a = 0; a < 3; a++) {
    if (p[a] !== 0) {
      const d = [0, 0, 0]; d[a] = p[a];
      dirs.push(d);
    }
  }
  // primary axis: y for U/D edges (p[1] != 0), z for middle edges
  const prim = p[1] !== 0 ? 1 : 2;
  dirs.sort((x, y) => {
    const px = x[prim] !== 0 ? 0 : 1;
    const py = y[prim] !== 0 ? 0 : 1;
    return px - py;
  });
  const fl = dirs.map((d) => FIDX.get(key3(p) + '|' + key3(d)));
  EDGE_FACELET.push(fl);
  EDGE_COLOR.push(fl.map((idx) => FACE_LETTER[(idx / 9) | 0]).join(''));
}

// Face-turn facelet permutations: new[i] = old[perm[f][i]]. Only the facelets
// in the face's layer (dot(pos, axis) == 1) move; the rest stay put.
const FACE_PERM = [];
for (let f = 0; f < 6; f++) {
  const perm = new Array(54);
  for (let j = 0; j < 54; j++) {
    const inLayer = FPOS[j][0] * FACE_DIR[f][0] + FPOS[j][1] * FACE_DIR[f][1] + FPOS[j][2] * FACE_DIR[f][2] === 1;
    if (!inLayer) { perm[j] = j; continue; }
    const np = rotM90(FPOS[j], FACE_DIR[f]);
    const nn = rotM90(FNORM[j], FACE_DIR[f]);
    perm[FIDX.get(key3(np) + '|' + key3(nn))] = j;
  }
  FACE_PERM.push(perm);
}

// ------------------------------------------------------------------ cubie cube
// cp/co: 8 corners; ep/eo: 12 edges. A cube is plain arrays.
function solvedCube() {
  return { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] };
}
function faceletsOf(c) {
  const out = new Array(54);
  for (let f = 0; f < 6; f++) out[f * 9 + 4] = FACE_LETTER[f];
  for (let i = 0; i < 8; i++) for (let n = 0; n < 3; n++)
    out[CORNER_FACELET[i][(n + c.co[i]) % 3]] = CORNER_COLOR[c.cp[i]][n];
  for (let i = 0; i < 12; i++) for (let n = 0; n < 2; n++)
    out[EDGE_FACELET[i][(n + c.eo[i]) % 2]] = EDGE_COLOR[c.ep[i]][n];
  return out.join('');
}
function cubeFromFacelets(s) {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  for (let f = 0; f < 6; f++) if (s[f * 9 + 4] !== FACE_LETTER[f]) return null;
  const c = solvedCube();
  const seenC = new Set();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const col1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const col2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === col1 && cc[2] === col2);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    c.cp[i] = j; c.co[i] = ori;
  }
  const seenE = new Set();
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]];
    const b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) { j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a); o = 1; }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    c.ep[i] = j; c.eo[i] = o;
  }
  if (faceletsOf(c) !== s) return null;
  return c;
}
// The 6 basic quarter turns as cubie permutations, derived by replaying the
// facelet permutation of each face on the solved cube.
const BASIC = [];
{
  const solved = faceletsOf(solvedCube());
  for (let f = 0; f < 6; f++) {
    const turned = new Array(54);
    for (let i = 0; i < 54; i++) turned[i] = solved[FACE_PERM[f][i]];
    const c = cubeFromFacelets(turned.join(''));
    if (c === null) throw new Error('basic move derivation failed for face ' + f + ': ' + turned.join(''));
    BASIC.push(c);
  }
}
// Apply move m (0..17: face*3+power, power 0 quarter, 1 half, 2 counter) to cube c in place.
function applyMove(c, m) {
  const face = BASIC[(m / 3) | 0];
  const times = (m % 3) + 1;
  for (let t = 0; t < times; t++) {
    const ncp = new Array(8); const nco = new Array(8);
    const nep = new Array(12); const neo = new Array(12);
    for (let i = 0; i < 8; i++) { const from = face.cp[i]; ncp[i] = c.cp[from]; nco[i] = (c.co[from] + face.co[i]) % 3; }
    for (let i = 0; i < 12; i++) { const from = face.ep[i]; nep[i] = c.ep[from]; neo[i] = (c.eo[from] + face.eo[i]) % 2; }
    c.cp = ncp; c.co = nco; c.ep = nep; c.eo = neo;
  }
  return c;
}
function isSolved(c) {
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}
const moveName = (m) => FACE_LETTER[(m / 3) | 0] + ['', '2', "'"][m % 3];

// ------------------------------------------------------------------ coordinates
// twist 0..2186 (base-3 of co[0..6]), flip 0..2047 (base-2 of eo[0..10]),
// FRtoBR 0..11879 (slice-edge positions among 12, colex rank, x24 order),
// URFtoDLF / URtoDF 0..20159 (6 pieces among 8 slots, colex x720 order),
// URtoUL / UBtoDF 0..1319 (3 pieces among 12 slots, colex x6 order).
const N_TWIST = 2187, N_FLIP = 2048, N_FRtoBR = 11880, N_SLICE = 495;
const N_URFtoDLF = 20160, N_URtoDF = 20160, N_URtoUL = 1320, N_UBtoDF = 1320;
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
function Cnk(n, k) {
  if (n < k || k < 0) return 0;
  if (k > n - k) k = n - k;
  let s = 1;
  for (let i = n, j = 1; i > n - k; i--, j++) { s *= i; s /= j; }
  return Math.round(s);
}
function twistGet(c) { let v = 0; for (let i = 0; i < 7; i++) v = 3 * v + c.co[i]; return v; }
function twistSet(c, t) {
  let parity = 0;
  for (let i = 6; i >= 0; i--) { c.co[i] = t % 3; t = (t / 3) | 0; parity += c.co[i]; }
  c.co[7] = (3 - (parity % 3)) % 3;
}
function flipGet(c) { let v = 0; for (let i = 0; i < 11; i++) v = 2 * v + c.eo[i]; return v; }
function flipSet(c, f) {
  let parity = 0;
  for (let i = 10; i >= 0; i--) { c.eo[i] = f % 2; f = (f / 2) | 0; parity += c.eo[i]; }
  c.eo[11] = (2 - (parity % 2)) % 2;
}
// Generic permutation coordinate: tracked pieces lo..hi (count k), slots 0..nSlots-1.
// get: colex rank of the tracked pieces' slots, times k!, plus Lehmer code of
// their order in slot order. set: inverse. Untracked slots hold -1.
function permGet(perm, lo, hi, nSlots) {
  const k = hi - lo + 1;
  const slots = [];
  const seq = [];
  for (let s = 0; s < nSlots; s++) {
    const p = perm[s];
    if (p >= lo && p <= hi) { slots.push(s); seq.push(p); }
  }
  let a = 0;
  for (let i = 0; i < k; i++) a += Cnk(slots[i], i + 1);
  let b = 0;
  const rem = [];
  for (let p = lo; p <= hi; p++) rem.push(p);
  for (let i = 0; i < k; i++) {
    const r = rem.indexOf(seq[i]);
    b = b * (k - i) + r;
    rem.splice(r, 1);
  }
  return a * FACT[k] + b;
}
function permSet(perm, lo, hi, nSlots, index) {
  const k = hi - lo + 1;
  const b = index % FACT[k];
  let a = (index / FACT[k]) | 0;
  // Lehmer decode b -> order of tracked pieces: digit i has weight (k-1-i)!.
  const rem = [];
  for (let p = lo; p <= hi; p++) rem.push(p);
  const seq = [];
  for (let i = 0; i < k; i++) {
    const r = (Math.floor(b / FACT[k - 1 - i]) % (k - i));
    seq.push(rem.splice(r, 1)[0]);
  }
  // colex decode a -> slots, greedy from the largest position
  const slots = new Array(k);
  for (let i = k - 1; i >= 0; i--) {
    let s = i;
    while (Cnk(s + 1, i + 1) <= a) s++;
    slots[i] = s;
    a -= Cnk(s, i + 1);
  }
  for (let s = 0; s < nSlots; s++) perm[s] = -1;
  for (let i = 0; i < k; i++) perm[slots[i]] = seq[i];
  return perm;
}
// Coordinate get/set on a cube object (cp/co/ep/eo arrays, untracked = -1).
const COORD = {
  twist: { get: twistGet, set: (c, v) => { c.cp = [0, 1, 2, 3, 4, 5, 6, 7]; twistSet(c, v); } },
  flip: { get: flipGet, set: (c, v) => { c.ep = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]; flipSet(c, v); } },
  FRtoBR: { get: (c) => permGet(c.ep, 8, 11, 12), set: (c, v) => { permSet(c.ep, 8, 11, 12, v); c.eo = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]; } },
  URFtoDLF: { get: (c) => permGet(c.cp, 0, 5, 8), set: (c, v) => { permSet(c.cp, 0, 5, 8, v); c.co = [0, 0, 0, 0, 0, 0, 0, 0]; } },
  URtoDF: { get: (c) => permGet(c.ep, 0, 5, 8), set: (c, v) => { permSet(c.ep, 0, 5, 8, v); c.eo = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]; } },
  URtoUL: { get: (c) => permGet(c.ep, 0, 2, 12), set: (c, v) => { permSet(c.ep, 0, 2, 12, v); c.eo = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]; } },
  UBtoDF: { get: (c) => permGet(c.ep, 3, 5, 12), set: (c, v) => { permSet(c.ep, 3, 5, 12, v); c.eo = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]; } },
};
function cornerParity(c) {
  let s = 0;
  for (let i = 7; i >= 1; i--) for (let j = i - 1; j >= 0; j--) if (c.cp[j] > c.cp[i]) s++;
  return s % 2;
}

// ------------------------------------------------------------------ tables
const T = {};
function moveTable(coord, size) {
  const table = new Int32Array(size * 18);
  const cube = solvedCube();
  for (let i = 0; i < size; i++) {
    COORD[coord].set(cube, i);
    for (let m = 0; m < 18; m++) {
      const saved = { cp: cube.cp.slice(), co: cube.co.slice(), ep: cube.ep.slice(), eo: cube.eo.slice() };
      applyMove(cube, m);
      table[i * 18 + m] = COORD[coord].get(cube);
      cube.cp = saved.cp; cube.co = saved.co; cube.ep = saved.ep; cube.eo = saved.eo;
    }
  }
  return table;
}
function pruningTable(size, moves, next, origin = 0) {
  const table = new Uint8Array(size).fill(255);
  table[origin] = 0;
  let frontier = [origin];
  let depth = 0;
  let done = 1;
  while (done < size) {
    depth++;
    const nextFrontier = [];
    for (const i of frontier) {
      for (const m of moves) {
        const j = next(i, m);
        if (table[j] === 255) { table[j] = depth; nextFrontier.push(j); done++; }
      }
    }
    frontier = nextFrontier;
    if (frontier.length === 0 && done < size) throw new Error('pruning table has unreachable entries');
  }
  return table;
}
const ALL_MOVES = Array.from({ length: 18 }, (_, m) => m);
// Phase 2 moves: U U2 U' R2 F2 D D2 D' L2 B2
const MOVES2 = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16];
const IN_MOVES2 = new Uint8Array(18);
for (const m of MOVES2) IN_MOVES2[m] = 1;
// Parity flip per move: quarter turns flip corner parity, half turns keep it.
const PARITY_MOVE = [new Uint8Array(18), new Uint8Array(18)];
for (let m = 0; m < 18; m++) { const q = (m % 3) !== 1; PARITY_MOVE[0][m] = q ? 1 : 0; PARITY_MOVE[1][m] = q ? 0 : 1; }

function initTables() {
  if (T.ready) return;
  T.twist = moveTable('twist', N_TWIST);
  T.flip = moveTable('flip', N_FLIP);
  T.FRtoBR = moveTable('FRtoBR', N_FRtoBR);
  T.URFtoDLF = moveTable('URFtoDLF', N_URFtoDLF);
  T.URtoDF = moveTable('URtoDF', N_URtoDF);
  T.URtoUL = moveTable('URtoUL', N_URtoUL);
  T.UBtoDF = moveTable('UBtoDF', N_UBtoDF);
  // merge[urtoul * 1320 + ubtodf] = URtoDF index of the combined edges, or -1.
  T.merge = new Int16Array(N_URtoUL * N_UBtoDF).fill(-1);
  {
    const a = solvedCube(); const b = solvedCube();
    for (let x = 0; x < N_URtoUL; x++) {
      COORD.URtoUL.set(a, x);
      for (let y = 0; y < N_UBtoDF; y++) {
        COORD.UBtoDF.set(b, y);
        let ok = true;
        for (let i = 0; i < 8; i++) if (a.ep[i] !== -1 && b.ep[i] !== -1) { ok = false; break; }
        // Only pairs whose tracked edges all sit in U/D slots are valid in G1.
        if (ok) for (let i = 8; i < 12; i++) if (a.ep[i] !== -1 || b.ep[i] !== -1) { ok = false; break; }
        if (!ok) continue;
        for (let i = 0; i < 8; i++) if (a.ep[i] !== -1) b.ep[i] = a.ep[i];
        const v = COORD.URtoDF.get(b);
        T.merge[x * N_UBtoDF + y] = v;
        // restore b's ep for the next y (UBtoDF.set overwrites it anyway)
      }
    }
  }
  // Phase-1 tables: the solved state's slice coordinate is 494 (slice edges
  // in slice positions), so BFS starts there, not at index 0.
  const SLICE_SOLVED = N_SLICE - 1;
  T.sliceTwist = pruningTable(N_SLICE * N_TWIST, ALL_MOVES, (i, m) => {
    const slice = i % N_SLICE;
    const twist = (i / N_SLICE) | 0;
    return T.twist[twist * 18 + m] * N_SLICE + ((T.FRtoBR[(slice * 24) * 18 + m] / 24) | 0);
  }, SLICE_SOLVED);
  T.sliceFlip = pruningTable(N_SLICE * N_FLIP, ALL_MOVES, (i, m) => {
    const slice = i % N_SLICE;
    const flip = (i / N_SLICE) | 0;
    return T.flip[flip * 18 + m] * N_SLICE + ((T.FRtoBR[(slice * 24) * 18 + m] / 24) | 0);
  }, SLICE_SOLVED);
  // Phase-2 tables: index (coord * 24 + sliceB) * 2 + parity, where sliceB is
  // FRtoBR % 24 (the order of the 4 slice edges; in G1 they sit in the slice
  // positions, so FRtoBR = 494*24 + sliceB).
  const SLICE_HOME = N_SLICE - 1; // 494: slice edges in slice positions
  T.sliceURFtoDLFParity = pruningTable(24 * N_URFtoDLF * 2, MOVES2, (i, m) => {
    const parity = i % 2;
    const sliceB = ((i / 2) | 0) % 24;
    const c = (i / 48) | 0;
    const nb = T.FRtoBR[(SLICE_HOME * 24 + sliceB) * 18 + m] - SLICE_HOME * 24;
    return (T.URFtoDLF[c * 18 + m] * 24 + nb) * 2 + PARITY_MOVE[parity][m];
  });
  T.sliceURtoDFParity = pruningTable(24 * N_URtoDF * 2, MOVES2, (i, m) => {
    const parity = i % 2;
    const sliceB = ((i / 2) | 0) % 24;
    const c = (i / 48) | 0;
    const nb = T.FRtoBR[(SLICE_HOME * 24 + sliceB) * 18 + m] - SLICE_HOME * 24;
    return (T.URtoDF[c * 18 + m] * 24 + nb) * 2 + PARITY_MOVE[parity][m];
  });
  T.ready = true;
}

// ------------------------------------------------------------------ rotations
// The 24 orientation-preserving rotations of the cube, as axis permutations
// with signs (det +1). M maps old coordinates to new ones.
const ROTATIONS = [];
{
  const perms = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  const signOf = (p) => {
    let inv = 0;
    for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) if (p[i] > p[j]) inv++;
    return inv % 2 === 0 ? 1 : -1;
  };
  for (const p of perms) for (let mask = 0; mask < 8; mask++) {
    const s = [0, 1, 2].map((i) => ((mask >> i) & 1) ? -1 : 1);
    if (signOf(p) * s[0] * s[1] * s[2] !== 1) continue;
    ROTATIONS.push({ perm: p.slice(), signs: s });
  }
}
function rotApply(R, v) {
  return [R.signs[0] * v[R.perm[0]], R.signs[1] * v[R.perm[1]], R.signs[2] * v[R.perm[2]]];
}
function rotApplyInv(R, w) {
  const out = [0, 0, 0];
  for (let i = 0; i < 3; i++) out[R.perm[i]] = R.signs[i] * w[i];
  return out;
}
// Direction triples per corner slot (ordered as CORNER_FACELET) and per edge
// slot (ordered as EDGE_FACELET), for orientation bookkeeping under rotation.
const CORNER_DIRS = [];
for (let i = 0; i < 8; i++) {
  const p = CORNER_POS[i];
  const d0 = [0, p[1], 0];
  const d1 = rotP120(d0, p);
  const d2 = rotP120(d1, p);
  CORNER_DIRS.push([d0, d1, d2]);
}
const EDGE_DIRS = [];
for (let i = 0; i < 12; i++) {
  const p = EDGE_POS[i];
  const dirs = [];
  for (let a = 0; a < 3; a++) if (p[a] !== 0) { const d = [0, 0, 0]; d[a] = p[a]; dirs.push(d); }
  const prim = p[1] !== 0 ? 1 : 2;
  dirs.sort((x, y) => (x[prim] !== 0 ? 0 : 1) - (y[prim] !== 0 ? 0 : 1));
  EDGE_DIRS.push(dirs);
}
const CORNER_POS_IDX = new Map(CORNER_POS.map((p, i) => [key3(p), i]));
const EDGE_POS_IDX = new Map(EDGE_POS.map((p, i) => [key3(p), i]));
const FACE_DIR_IDX = new Map(FACE_DIR.map((d, i) => [key3(d), i]));
// Rotate a cube by R; returns a fresh cube. Also returns the move map:
// rotated-frame move m' -> original-frame move.
function rotateCube(c, R) {
  const out = solvedCube();
  for (let p = 0; p < 8; p++) {
    const np = CORNER_POS_IDX.get(key3(rotApply(R, CORNER_POS[p])));
    const d = CORNER_DIRS[p][c.co[p]];
    const nd = rotApply(R, d);
    out.cp[np] = c.cp[p];
    out.co[np] = CORNER_DIRS[np].findIndex((x) => x[0] === nd[0] && x[1] === nd[1] && x[2] === nd[2]);
  }
  for (let q = 0; q < 12; q++) {
    const nq = EDGE_POS_IDX.get(key3(rotApply(R, EDGE_POS[q])));
    const d = EDGE_DIRS[q][c.eo[q]];
    const nd = rotApply(R, d);
    out.ep[nq] = c.ep[q];
    out.eo[nq] = EDGE_DIRS[nq].findIndex((x) => x[0] === nd[0] && x[1] === nd[1] && x[2] === nd[2]);
  }
  return out;
}
function moveMapFor(R) {
  const map = new Array(18);
  for (let f = 0; f < 6; f++) {
    const back = FACE_DIR_IDX.get(key3(rotApplyInv(R, FACE_DIR[f])));
    for (let pw = 0; pw < 3; pw++) map[f * 3 + pw] = back * 3 + pw;
  }
  return map;
}
// Cubie composition: multiply(a, b) applies the permutation a to the state b
// (same convention as applyMove).
function multiply(a, b) {
  const cp = new Array(8); const co = new Array(8);
  const ep = new Array(12); const eo = new Array(12);
  for (let i = 0; i < 8; i++) { const from = a.cp[i]; cp[i] = b.cp[from]; co[i] = (b.co[from] + a.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { const from = a.ep[i]; ep[i] = b.ep[from]; eo[i] = (b.eo[from] + a.eo[i]) % 2; }
  return { cp, co, ep, eo };
}
function inverseRotation(R) {
  const perm = [0, 0, 0]; const signs = [0, 0, 0];
  for (let i = 0; i < 3; i++) { perm[R.perm[i]] = i; signs[R.perm[i]] = R.signs[i]; }
  return { perm, signs };
}
// The conjugate R.c.R^-1: the cube with the same structure but a different
// axis playing the role of U/D. Solving it and mapping the moves back by
// moveMapFor (each move conjugated by R^-1) solves the original cube. This
// is the multi-axis trick; the plain product R.c does NOT work with it.
function conjugateCube(c, R) {
  const Rs = rotateCube(solvedCube(), R);
  const Rinv = rotateCube(solvedCube(), inverseRotation(R));
  return multiply(Rs, multiply(c, Rinv));
}

// ------------------------------------------------------------------ two-phase search
// Resumable sweep: levels of phase-1 depth are enumerated in order; a level
// interrupted by the node budget is retried from scratch on the next call
// (its cost is bounded by one slice). Keeps the best solution found.
const NEXT1 = Array.from({ length: 7 }, (_, last) => {
  const out = [];
  for (let face = 0; face < 6; face++)
    if (last === 6 || (face !== last && face !== last - 3))
      for (let p = 0; p < 3; p++) out.push(face * 3 + p);
  return out;
});
const NEXT2 = Array.from({ length: 7 }, (_, last) =>
  MOVES2.filter((m) => last === 6 || (((m / 3) | 0) !== last && ((m / 3) | 0) !== last - 3)));

class TwoPhase {
  constructor(cube) {
    this.flip0 = COORD.flip.get(cube);
    this.twist0 = COORD.twist.get(cube);
    this.frtobr0 = COORD.FRtoBR.get(cube);
    this.slice0 = (this.frtobr0 / 24) | 0;
    this.parity0 = cornerParity(cube);
    this.urftodlf0 = COORD.URFtoDLF.get(cube);
    this.urtoul0 = COORD.URtoUL.get(cube);
    this.ubtodf0 = COORD.UBtoDF.get(cube);
    this.best = null;
    this.bestLen = Infinity;
    this.nextD1 = 0;
    this.spent = 0;
    this.limit = 0;
    this.stop = false;
    this.path = new Int8Array(64);
  }
  dist1(flip, twist, slice) {
    return Math.max(T.sliceFlip[N_SLICE * flip + slice], T.sliceTwist[N_SLICE * twist + slice]);
  }
  dist2(urtodf, urftodlf, sliceB, parity) {
    return Math.max(
      T.sliceURtoDFParity[(24 * urtodf + sliceB) * 2 + parity],
      T.sliceURFtoDLFParity[(24 * urftodlf + sliceB) * 2 + parity]);
  }
  phase2(depth, togo, urtodf, urftodlf, sliceB, parity, last) {
    if (++this.spent > this.limit) { this.stop = true; return false; }
    if (togo === 0) return this.dist2(urtodf, urftodlf, sliceB, parity) === 0;
    if (this.dist2(urtodf, urftodlf, sliceB, parity) > togo) return false;
    const next = NEXT2[last];
    for (let k = 0; k < next.length; k++) {
      const m = next[k];
      this.path[depth] = m;
      if (this.phase2(depth + 1, togo - 1,
        T.URtoDF[urtodf * 18 + m], T.URFtoDLF[urftodlf * 18 + m],
        T.FRtoBR[(494 * 24 + sliceB) * 18 + m] - 494 * 24,
        PARITY_MOVE[parity][m], (m / 3) | 0)) return true;
      if (this.stop) return false;
    }
    return false;
  }
  startPhase2(d1) {
    let urftodlf = this.urftodlf0;
    let frtobr = this.frtobr0;
    let parity = this.parity0;
    let urtoul = this.urtoul0;
    let ubtodf = this.ubtodf0;
    for (let i = 0; i < d1; i++) {
      const m = this.path[i];
      urftodlf = T.URFtoDLF[urftodlf * 18 + m];
      frtobr = T.FRtoBR[frtobr * 18 + m];
      parity = PARITY_MOVE[parity][m];
      urtoul = T.URtoUL[urtoul * 18 + m];
      ubtodf = T.UBtoDF[ubtodf * 18 + m];
    }
    const urtodf = T.merge[urtoul * N_UBtoDF + ubtodf];
    if (urtodf < 0) return;
    const sliceB = frtobr % 24;
    const last = d1 === 0 ? 6 : (this.path[d1 - 1] / 3) | 0;
    const d2min = this.dist2(urtodf, urftodlf, sliceB, parity);
    for (let d2 = d2min; d1 + d2 < this.bestLen; d2++) {
      if (this.phase2(d1, d2, urtodf, urftodlf, sliceB, parity, last)) {
        this.best = Array.from(this.path.subarray(0, d1 + d2));
        this.bestLen = d1 + d2;
        return;
      }
      if (this.stop) return;
    }
  }
  phase1(depth, togo, flip, twist, slice, last) {
    if (++this.spent > this.limit) { this.stop = true; return; }
    if (togo === 0) {
      if (this.dist1(flip, twist, slice) === 0 && (depth === 0 || !IN_MOVES2[this.path[depth - 1]]))
        this.startPhase2(depth);
      return;
    }
    if (this.dist1(flip, twist, slice) > togo) return;
    const next = NEXT1[last];
    for (let k = 0; k < next.length; k++) {
      const m = next[k];
      this.path[depth] = m;
      this.phase1(depth + 1, togo - 1,
        T.flip[flip * 18 + m], T.twist[twist * 18 + m],
        (T.FRtoBR[(slice * 24) * 18 + m] / 24) | 0, (m / 3) | 0);
      if (this.stop) return;
    }
  }
  // Continue the sweep with a fresh node budget. Returns nodes spent.
  run(budget) {
    this.limit = budget;
    this.spent = 0;
    this.stop = false;
    while (this.nextD1 < this.bestLen && !this.stop) {
      const d1 = this.nextD1;
      const before = this.spent;
      this.phase1(0, d1, this.flip0, this.twist0, this.slice0, 6);
      if (this.stop) break; // level interrupted; retry it next call
      this.nextD1 = d1 + 1;
      void before;
    }
    return this.spent;
  }
}

// ------------------------------------------------------------------ driver
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const TOTAL_NODES = Number(process.env.SOLVER_TOTAL_NODES ?? '24000000');
const CHUNK_NODES = Number(process.env.SOLVER_CHUNK_NODES ?? '1200000');
const MAX_LEN_CAP = 22; // never look for solutions longer than this

function solveOne(cube, budget) {
  // One pass over the rotation set, equal slices, keeping the global best.
  let best = null;
  let bestLen = Infinity;
  let spent = 0;
  const states = [];
  for (let r = 0; r < ROT_SET.length; r++) {
    const R = ROT_SET[r];
    const rc = conjugateCube(cube, R);
    const tp = new TwoPhase(rc);
    const map = moveMapFor(R);
    states.push({ tp, map });
  }
  const slice = Math.max(1, Math.floor(budget / ROT_SET.length));
  for (const st of states) {
    if (bestLen <= 14) break;
    const used = st.tp.run(Math.min(slice, Math.max(0, budget - spent)));
    spent += used;
    if (st.tp.bestLen < bestLen) {
      bestLen = st.tp.bestLen;
      best = st.tp.best.map((m) => st.map[m]);
    }
    if (spent >= budget) break;
  }
  return { best, bestLen, spent, states };
}

// The rotations differ mainly by which axis pair is vertical (U/D) for the
// two-phase decomposition: U<->D swap and spins about that axis are near-
// isomorphic searches, so the distinct choices are the 3 axis pairs.
// AXIS3 = one rotation per axis pair; AXIS6 = one per face-to-U.
const AXIS3 = [];
const AXIS6 = [];
{
  const seenPair = new Set();
  const seenFace = new Set();
  for (const R of ROTATIONS) {
    const face = FACE_DIR_IDX.get(key3(rotApplyInv(R, [0, 1, 0])));
    const opp = face < 3 ? face + 3 : face - 3;
    const pair = Math.min(face, opp);
    if (!seenPair.has(pair)) { seenPair.add(pair); AXIS3.push(R); }
    if (!seenFace.has(face)) { seenFace.add(face); AXIS6.push(R); }
  }
}
// Rotation set in use: 3 axes by default (U<->D swap and spins are isomorphic,
// so 3 axis pairs capture all the diversity); 6 or 24 via SOLVER_ROTATIONS.
const ROT_SET = process.env.SOLVER_ROTATIONS === '24' ? ROTATIONS
  : process.env.SOLVER_ROTATIONS === '6' ? AXIS6 : AXIS3;

function main() {
  initTables();
  const ids = readdirSync(I).sort();
  const jobs = ids.map((id) => {
    const cube = cubeFromFacelets(readFileSync(join(I, id, 'cube.txt'), 'utf8').trim());
    if (cube === null) throw new Error(id + '/cube.txt names no cube');
    return { id, cube, best: null, bestLen: Infinity, spent: 0, states: null };
  });
  let budgetLeft = TOTAL_NODES;
  const perCube = Math.floor(TOTAL_NODES / jobs.length);
  for (const job of jobs) {
    const r = solveOne(job.cube, perCube);
    job.best = r.best; job.bestLen = r.bestLen; job.spent = r.spent; job.states = r.states;
    budgetLeft -= r.spent;
  }
  // Redistribution: grant chunks to the worst cubes first, round-robin.
  let improved = true;
  while (budgetLeft >= CHUNK_NODES && improved) {
    improved = false;
    const order = jobs
      .filter((j) => j.bestLen > 14)
      .sort((a, b) => b.bestLen - a.bestLen || (a.id < b.id ? -1 : 1));
    for (const job of order) {
      if (budgetLeft < CHUNK_NODES) break;
      const grant = Math.min(CHUNK_NODES, budgetLeft);
      let used = 0;
      for (const st of job.states) {
        if (job.bestLen <= 14) break;
        const u = st.tp.run(Math.min(Math.max(1, Math.floor(grant / ROTATIONS.length)), Math.max(0, grant - used)));
        used += u;
        if (st.tp.bestLen < job.bestLen) {
          job.bestLen = st.tp.bestLen;
          job.best = st.tp.best.map((m) => st.map[m]);
          improved = true;
        }
        if (used >= grant) break;
      }
      job.spent += used;
      budgetLeft -= used;
    }
  }
  for (const job of jobs) {
    mkdirSync(join(O, job.id), { recursive: true });
    const moves = job.best ?? [];
    // Safety: verify the solution solves the cube before writing.
    const check = job.cube;
    const test = { cp: check.cp.slice(), co: check.co.slice(), ep: check.ep.slice(), eo: check.eo.slice() };
    for (const m of moves) applyMove(test, m);
    if (!isSolved(test)) throw new Error(job.id + ': internal solution does not solve the cube');
    writeFileSync(join(O, job.id, 'solution.txt'), moves.map(moveName).join(' ') + '\n');
  }
  if (process.env.SOLVER_DEBUG) {
    for (const job of jobs) console.error(job.id, 'len', job.bestLen, 'nodes', job.spent);
    console.error('budgetLeft', budgetLeft);
  }
}

if (process.argv[1] && import.meta.url === new URL('file://' + process.argv[1]).href) main();
export { initTables, cubeFromFacelets, faceletsOf, applyMove, isSolved, solveOne, TwoPhase, rotateCube, conjugateCube, moveMapFor, ROTATIONS, COORD, T, BASIC, moveName, solvedCube };
