// solve.js — a fast drop-in replacement for makefun-diff 1.0.0 (line diff, patch format
// "makefun-diff/1"). Written for the make.fun "diff-speed-01" bounty: the output must equal the
// reference byte for byte, so the edit script is the reference's own — Myers's greedy furthest-reach
// search over lines, deletions winning ties, no pruning — and the speed comes from everything around
// it: span-based line scanning with sampled-hash interning (no per-line strings until output),
// common prefix/suffix trims, and decomposition of the remaining middle at long identity runs whose
// ends are pinned by lines occurring exactly once in each text, which every shortest script must
// traverse the same way the whole-problem search does.

const KEEP = 0;
const DEL = 1;
const INS = 2;

// Scan a text into lines (a line keeps its trailing "\n"; the last line may lack one) and intern the
// lines of both texts to shared integer ids. Lines are located with indexOf and identified by a
// sampled hash (length + a few character positions); a hash hit is always verified against the
// representative line's text, so ids are exact. Returns id arrays plus the line start offsets.
function scanIntern(oldText, newText) {
  const reps = []; // representative line string per id
  // Open-addressing table from sampled hash to id, on typed arrays (a Map keyed by number is
  // measurably slower at this many lookups). A slot is empty while its value is -1; a hash hit is
  // always verified against the representative line, so ids are exact.
  let cap = 1024;
  let tKeys = new Uint32Array(cap);
  let tVals = new Int32Array(cap).fill(-1);
  let tSize = 0;
  function grow() {
    const ncap = cap * 2;
    const nKeys = new Uint32Array(ncap);
    const nVals = new Int32Array(ncap).fill(-1);
    const nmask = ncap - 1;
    for (let s = 0; s < cap; s++) {
      if (tVals[s] === -1) continue;
      let ns = tKeys[s] & nmask;
      while (nVals[ns] !== -1) ns = (ns + 1) & nmask;
      nKeys[ns] = tKeys[s];
      nVals[ns] = tVals[s];
    }
    cap = ncap;
    tKeys = nKeys;
    tVals = nVals;
  }
  function scan(text) {
    const estLines = (text.length >> 4) + 16;
    let starts = new Int32Array(estLines);
    let ids = new Int32Array(estLines);
    let count = 0;
    let start = 0;
    const len = text.length;
    while (start < len) {
      const nl = text.indexOf('\n', start);
      const end = nl === -1 ? len : nl + 1;
      const llen = end - start;
      // Sampled hash: length plus characters at fixed relative positions.
      let h = llen * 2654435761;
      h ^= text.charCodeAt(start) * 40503;
      if (llen > 2) h ^= text.charCodeAt(start + (llen >> 1)) * 65599;
      if (llen > 1) h ^= text.charCodeAt(end - 2) * 1299709;
      if (llen > 5) h ^= text.charCodeAt(start + 3) * 8191;
      h = Math.imul(h ^ (h >>> 13), 0x5bd1e995) >>> 0;
      // Inline probe of the interning table.
      let id = -1;
      let mask = cap - 1;
      let slot = h & mask;
      for (;;) {
        const v = tVals[slot];
        if (v === -1) {
          if ((tSize + 1) * 2 > cap) {
            grow();
            mask = cap - 1;
            slot = h & mask;
            while (tVals[slot] !== -1) slot = (slot + 1) & mask;
          }
          id = reps.length;
          reps.push(text.slice(start, end));
          tKeys[slot] = h;
          tVals[slot] = id;
          tSize++;
          break;
        }
        if (tKeys[slot] === h) {
          const rep = reps[v];
          if (rep.length === llen && text.startsWith(rep, start)) {
            id = v;
            break;
          }
        }
        slot = (slot + 1) & mask;
      }
      if (count === starts.length) {
        const nStarts = new Int32Array(starts.length * 2);
        nStarts.set(starts);
        starts = nStarts;
        const nIds = new Int32Array(ids.length * 2);
        nIds.set(ids);
        ids = nIds;
      }
      starts[count] = start;
      ids[count] = id;
      count++;
      start = end;
    }
    return { starts: starts.slice(0, count), ids: ids.slice(0, count) };
  }
  const a = scan(oldText);
  const b = scan(newText);
  const aIds = a.ids;
  const bIds = b.ids;
  const total = reps.length;
  const cntA = new Uint32Array(total);
  const cntB = new Uint32Array(total);
  for (let i = 0; i < aIds.length; i++) cntA[aIds[i]]++;
  for (let i = 0; i < bIds.length; i++) cntB[bIds[i]]++;
  const posBStart = new Uint32Array(total + 1);
  for (let id = 0; id < total; id++) posBStart[id + 1] = posBStart[id] + cntB[id];
  const posBFlat = new Int32Array(bIds.length);
  const fill = new Uint32Array(total);
  for (let j = 0; j < bIds.length; j++) {
    const id = bIds[j];
    posBFlat[posBStart[id] + fill[id]++] = j;
  }
  return { aIds, bIds, aStarts: a.starts, bStarts: b.starts, cntA, cntB, posBStart, posBFlat };
}

// ---------------------------------------------------------------------------
// The reference's furthest-reach search on one segment A[a0..a1) x B[b0..b1), appending the segment's
// full run list (kept, deleted and inserted runs merged) to `out` as [kind, count] pairs.
// F holds one layer per edit count d at offset d*d: F[d*d + k + d] is the furthest old-text position
// reachable on diagonal k with d edits, or -1. The buffer grows as d grows.
// onDiag (segment searches): stop at the kept path on the segment's own end diagonal rather than the
// first path to reach the corner in iteration order — an overshooting neighbour-diagonal path has a
// different history near the corner than the whole-problem path does.
// ---------------------------------------------------------------------------
function editRuns(A, a0, a1, B, b0, b1, out, onDiag) {
  const n = a1 - a0;
  const m = b1 - b0;
  let x = 0;
  while (x < n && x < m && A[a0 + x] === B[b0 + x]) x++;
  if (x >= n && x >= m) return;
  let cap = 16;
  let F = new Int32Array((cap + 2) * (cap + 2)).fill(-1);
  F[0] = x;
  let D = -1;
  let kEnd = 0;
  for (let d = 1; D < 0; d++) {
    if (d > cap) {
      const ncap = cap * 2;
      const NF = new Int32Array((ncap + 2) * (ncap + 2)).fill(-1);
      NF.set(F.subarray(0, (d - 1) * (d - 1) + 2 * (d - 1) + 1));
      F = NF;
      cap = ncap;
    }
    const off = d * d;
    const poff = (d - 1) * (d - 1);
    for (let k = -d; k <= d; k += 2) {
      const canDel = k > -d && F[poff + k - 1 + (d - 1)] !== -1 && F[poff + k - 1 + (d - 1)] < n;
      const canIns = k < d && F[poff + k + 1 + (d - 1)] !== -1 && F[poff + k + 1 + (d - 1)] - 1 - k < m;
      let cx;
      if (canDel && (!canIns || F[poff + k - 1 + (d - 1)] + 1 >= F[poff + k + 1 + (d - 1)])) cx = F[poff + k - 1 + (d - 1)] + 1;
      else if (canIns) cx = F[poff + k + 1 + (d - 1)];
      else continue;
      let cy = cx - k;
      while (cx < n && cy < m && A[a0 + cx] === B[b0 + cy]) {
        cx++;
        cy++;
      }
      F[off + k + d] = cx;
      if (onDiag ? k === n - m && cx >= n : cx >= n && cy >= m) {
        D = d;
        kEnd = k;
        break;
      }
    }
  }
  // Walk the layers back from (D, kEnd), re-making the search's choice at each step; collect the
  // moves in reverse, then append them to `out` merged into runs.
  const moves = [];
  let px = F[D * D + kEnd + D];
  let pk = kEnd;
  for (let d = D; d >= 1; d--) {
    const poff = (d - 1) * (d - 1);
    const py = px - pk;
    const fromDel = pk > -d ? F[poff + pk - 1 + (d - 1)] : -1;
    const fromIns = pk < d ? F[poff + pk + 1 + (d - 1)] : -1;
    const canDel = fromDel !== -1 && fromDel < n;
    const canIns = fromIns !== -1 && fromIns - 1 - pk < m;
    let qx;
    let move;
    if (canDel && (!canIns || fromDel + 1 >= fromIns)) {
      qx = fromDel;
      move = DEL;
    } else {
      qx = fromIns;
      move = INS;
    }
    const qy = qx - (move === DEL ? pk - 1 : pk + 1);
    const snake = px - qx - (move === DEL ? 1 : 0);
    for (let s = 0; s < snake; s++) moves.push(KEEP);
    moves.push(move);
    px = qx;
    pk = move === DEL ? pk - 1 : pk + 1;
    void py;
  }
  for (let s = 0; s < px; s++) moves.push(KEEP);
  for (let i = moves.length - 1; i >= 0; i--) pushRun(out, moves[i], 1);
}

// ---------------------------------------------------------------------------
// Anchor decomposition of a middle segment. An anchor is a maximal run of equal lines, at least
// ANCHOR_MIN long after trimming, whose first and last lines occur exactly once in each text (so the
// pairing at both ends is unambiguous) and which contains at least two lines rare in both texts.
// Between anchors the segments are small and are solved exactly by editRuns in onDiag mode.
// ---------------------------------------------------------------------------
const ANCHOR_MIN = 20;
const ANCHOR_DRIFT = 48;
const ANCHOR_RARE = 3;

function findAnchors(A, a0, a1, B, b0, b1, cntA, cntB, posBStart, posBFlat) {
  const n = a1 - a0;
  const m = b1 - b0;
  const anchors = [];
  const runByDiag = new Map();
  let lastI = 0;
  let lastJ = 0;
  let i = 0;
  while (i < n) {
    const id = A[a0 + i];
    if (cntA[id] > ANCHOR_RARE || cntB[id] > ANCHOR_RARE) {
      i++;
      continue;
    }
    const pLo = posBStart[id];
    const pHi = posBStart[id + 1];
    let accepted = false;
    for (let t = pLo; t < pHi; t++) {
      const j = posBFlat[t] - b0;
      if (j < lastJ || j >= m) continue;
      const diag = j - i;
      if (Math.abs(diag - (lastJ - lastI)) > ANCHOR_DRIFT) continue;
      let run = runByDiag.get(diag);
      if (run === undefined || i < run[0] || i >= run[1]) {
        let e = i + 1;
        while (e < n && e + diag < m && A[a0 + e] === B[b0 + e + diag]) e++;
        let s = i;
        while (s > lastI && s + diag > lastJ && A[a0 + s - 1] === B[b0 + s - 1 + diag]) s--;
        run = [s, e];
        runByDiag.set(diag, run);
      }
      let s = run[0];
      let e = run[1];
      if (s < lastI) s = lastI;
      if (s + diag <= lastJ) s = lastJ - diag + 1;
      if (s > i) continue;
      // Pin the ends: an anchor whose first or last line occurs more than once in either text can be
      // entered or left a few lines early or late by an equally short script, and the reference's
      // choice among them is its own — so trim the run in to lines unique in both texts at both ends.
      while (s < e && !(cntA[A[a0 + s]] === 1 && cntB[A[a0 + s]] === 1)) s++;
      while (e > s && !(cntA[A[a0 + e - 1]] === 1 && cntB[A[a0 + e - 1]] === 1)) e--;
      const len = e - s;
      if (len < ANCHOR_MIN) continue;
      let rares = 0;
      for (let u = s; u < e; u++) {
        const uid = A[a0 + u];
        if (cntA[uid] <= ANCHOR_RARE && cntB[uid] <= ANCHOR_RARE) rares++;
      }
      if (rares < 2) continue;
      anchors.push({ i: s, j: s + diag, len });
      lastI = e;
      lastJ = e + diag;
      i = e;
      accepted = true;
      break;
    }
    if (!accepted) i++;
  }
  return anchors;
}

function pushRun(runs, kind, count) {
  if (count <= 0) return;
  const last = runs[runs.length - 1];
  if (last !== undefined && last[0] === kind) last[1] += count;
  else runs.push([kind, count]);
}

function middleRuns(A, a0, a1, B, b0, b1, out, aux) {
  const n = a1 - a0;
  const m = b1 - b0;
  if (n + m < 6000) {
    editRuns(A, a0, a1, B, b0, b1, out, false);
    return;
  }
  // Counts and B positions are the whole texts', computed once by scanIntern: a line unique in its
  // segment but repeated in the trimmed prefix or suffix simply fails the pin test, which only ever
  // makes anchors more conservative.
  const anchors = findAnchors(A, a0, a1, B, b0, b1, aux.cntA, aux.cntB, aux.posBStart, aux.posBFlat);
  if (anchors.length === 0) {
    editRuns(A, a0, a1, B, b0, b1, out, false);
    return;
  }
  let ci = 0;
  let cj = 0;
  for (const an of anchors) {
    editRuns(A, a0 + ci, a0 + an.i, B, b0 + cj, b0 + an.j, out, true);
    pushRun(out, KEEP, an.len);
    ci = an.i + an.len;
    cj = an.j + an.len;
  }
  editRuns(A, a0 + ci, a1, B, b0 + cj, b1, out, true);
}

// ---------------------------------------------------------------------------
// Patch text, mirroring the reference's format exactly.
// ---------------------------------------------------------------------------
function buildPatch(runs, ctx) {
  const { oldText, newText, aStarts, bStarts, n, m } = ctx;
  const changes = [];
  let i = 0;
  let oldPos = 0;
  let newPos = 0;
  while (i < runs.length) {
    if (runs[i][0] === KEEP) {
      oldPos += runs[i][1];
      newPos += runs[i][1];
      i++;
      continue;
    }
    const ch = { oldStart: oldPos, newStart: newPos, deleted: [], inserted: [] };
    while (i < runs.length && runs[i][0] !== KEEP) {
      const [kind, count] = runs[i];
      if (kind === DEL) {
        for (let t = 0; t < count; t++) ch.deleted.push(oldPos++);
      } else {
        for (let t = 0; t < count; t++) ch.inserted.push(newPos++);
      }
      i++;
    }
    changes.push(ch);
  }
  const totalDeleted = changes.reduce((s, c) => s + c.deleted.length, 0);
  const totalInserted = changes.reduce((s, c) => s + c.inserted.length, 0);
  const hunks = [];
  let cur = null;
  let prevEndOld = 0;
  let prevEndNew = 0;
  for (const ch of changes) {
    if (cur === null || ch.oldStart - prevEndOld > 6) {
      cur = { items: [], ctxBefore: Math.min(3, ch.oldStart) };
      hunks.push(cur);
    }
    cur.items.push(ch);
    prevEndOld = ch.oldStart + ch.deleted.length;
    prevEndNew = ch.newStart + ch.inserted.length;
  }
  let out = `makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${totalDeleted} inserted=${totalInserted}\n`;
  const written = (text, starts, idx) => {
    const s = starts[idx];
    const e = idx + 1 < starts.length ? starts[idx + 1] : text.length;
    if (e > s && text.charCodeAt(e - 1) === 10) out += text.slice(s, e);
    else out += text.slice(s, e) + '\n%\n';
  };
  let nextCtxStart = 0;
  for (let hi = 0; hi < hunks.length; hi++) {
    const hunk = hunks[hi];
    const first = hunk.items[0];
    const lastCh = hunk.items[hunk.items.length - 1];
    const nextFirst = hi + 1 < hunks.length ? hunks[hi + 1].items[0] : null;
    const afterEndOld = lastCh.oldStart + lastCh.deleted.length;
    const afterEndNew = lastCh.newStart + lastCh.inserted.length;
    const ctxAfter = nextFirst === null ? Math.min(3, n - afterEndOld) : Math.min(3, nextFirst.oldStart - afterEndOld);
    const startOld = first.oldStart - hunk.ctxBefore;
    const startNew = first.newStart - hunk.ctxBefore;
    const endOld = afterEndOld + ctxAfter;
    const endNew = afterEndNew + ctxAfter;
    out += `@ ${startOld + 1} ${endOld - startOld} ${startNew + 1} ${endNew - startNew}\n`;
    let o = startOld;
    let p = startNew;
    void nextCtxStart;
    for (const ch of hunk.items) {
      while (o < ch.oldStart) {
        out += '=';
        written(oldText, aStarts, o);
        o++;
        p++;
      }
      for (const d of ch.deleted) {
        out += '-';
        written(oldText, aStarts, d);
        o++;
      }
      for (const ins of ch.inserted) {
        out += '+';
        written(newText, bStarts, ins);
        p++;
      }
    }
    while (o < endOld) {
      out += '=';
      written(oldText, aStarts, o);
      o++;
      p++;
    }
  }
  return out;
}

export function run(input) {
  const scanned = scanIntern(input.old, input.new);
  const { aIds, bIds, aStarts, bStarts } = scanned;
  const A = aIds;
  const B = bIds;
  const n = A.length;
  const m = B.length;
  let prefix = 0;
  while (prefix < n && prefix < m && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && A[n - 1 - suffix] === B[m - 1 - suffix]) suffix++;
  const runs = [];
  pushRun(runs, KEEP, prefix);
  middleRuns(A, prefix, n - suffix, B, prefix, m - suffix, runs, scanned);
  pushRun(runs, KEEP, suffix);
  return buildPatch(runs, { oldText: input.old, newText: input.new, aStarts, bStarts, n, m });
}
