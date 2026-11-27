// Fast drop-in for makefun-diff 1.0.0 (make.fun's own line diff).
//
// Same answers, much less work: the reference walks Myers's search while
// building a linked list of path objects for every diagonal it visits, so
// its cost is dominated by allocation. This module instead works on
// interned line ids (small ints in typed arrays), runs the same greedy
// search over one flat Int32Array, and keeps every round's furthest-x
// row so the single winning path can be walked back afterwards.
//
// The rules it follows, exactly as the reference states them:
//  - a text is cut after every "\n"; a last line with no "\n" is a line too,
//    and two lines are equal only when they are the same code units,
//    newline or its absence included;
//  - the common prefix of lines is kept, then the common suffix of what
//    is left; Myers's greedy search runs on the middle;
//  - on each diagonal the path reaching furthest into the old text wins,
//    and when a deletion and an insertion reach the same point the
//    deletion wins; no move passes either text's end, no edge diagonal
//    is pruned, and every run of lines equal in both is followed as far
//    as it goes; the first path to reach both ends is the script;
//  - the patch is "makefun-diff/1 old=N new=M hunks=H deleted=D
//    inserted=I", then per hunk "@ os ol ns nl" and one line per line it
//    covers ("=" kept, "-" deleted, "+" inserted); each change run lists
//    its deletions before its insertions and shows up to 3 kept lines
//    before and after it; two runs at most 6 kept lines apart share a
//    hunk; a line that ends its text with no newline is written with one
//    and followed by a "%" line; identical texts are the header alone.

// Run kinds in the edit script.
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

// Kept lines a hunk shows before and after each change run.
const CONTEXT = 3;

/**
 * A text's lines, each with its "\n" (the last one without, when the text
 * does not end in one). The empty text has no lines; "\n" has one, an
 * empty line.
 */
function splitLines(text) {
  const parts = text.split('\n');
  const lines = new Array(parts.length);
  const last = parts.length - 1;
  for (let i = 0; i < last; i++) lines[i] = parts[i] + '\n';
  if (parts[last] !== '') lines[last] = parts[last];
  else lines.length = last;
  return lines;
}

/**
 * Give every distinct line of the two texts a small integer id, shared
 * between them, and return the two texts as Int32Arrays of those ids.
 * A fresh table per call: nothing is carried from one case to the next.
 * Lines are compared by id from here on, which is what makes the long
 * snake walks and the prefix/suffix scans cheap.
 */
function internLines(oldLines, newLines) {
  const ids = new Map();
  const a = new Int32Array(oldLines.length);
  const b = new Int32Array(newLines.length);
  let next = 0;
  for (let i = 0; i < oldLines.length; i++) {
    const line = oldLines[i];
    let id = ids.get(line);
    if (id === undefined) {
      id = next++;
      ids.set(line, id);
    }
    a[i] = id;
  }
  for (let i = 0; i < newLines.length; i++) {
    const line = newLines[i];
    let id = ids.get(line);
    if (id === undefined) {
      id = next++;
      ids.set(line, id);
    }
    b[i] = id;
  }
  return [a, b];
}

/**
 * Myers's greedy search over the id arrays a (length n) and b (length m).
 *
 * Returns { d, k, vs, sent } where d is the edit distance, k the diagonal
 * the winning path ends on (n - m), vs the history, and sent the value
 * that marks a dead diagonal. vs[d * d + (k + d)] is the furthest
 * old-lines-consumed count reached on diagonal k after d edits and its
 * snake, or sent when that diagonal holds no path. Rows are triangular,
 * so the whole history is (d + 1) * (d + 1) entries; they are 16-bit
 * while the old text is short enough for that (x never exceeds n), which
 * halves the history's traffic, and 32-bit otherwise. Every slot of a
 * row is written before the next row reads it, so no row is ever filled
 * with the sentinel up front.
 */
function myersSearch(a, b, n, m) {
  const small = n < 65535;
  const Hist = small ? Uint16Array : Int32Array;
  const sent = small ? 0xffff : -1;
  // One flat history, grown by doubling.
  let capD = 2048;
  let vs = new Hist((capD + 1) * (capD + 1));

  // d = 0: the snake from (0, 0) alone.
  let x = 0;
  const first = n < m ? n : m;
  while (x < first && a[x] === b[x]) x++;
  vs[0] = x;
  if (x === n && x === m) return { d: 0, k: 0, vs, sent };

  for (let d = 1; ; d++) {
    if (d > capD) {
      const nextCap = capD * 2;
      const grown = new Hist((nextCap + 1) * (nextCap + 1));
      grown.set(vs);
      vs = grown;
      capD = nextCap;
    }
    const base = d * d;
    const prev = (d - 1) * (d - 1);
    // Diagonal k reads its deletion candidate at prev + k + d - 2 and its
    // insertion candidate at prev + k + d; its own slot is base + k + d.
    // All three indices rise by 2 as k rises by 2.
    let iDel = prev - 2;
    let iIns = prev;
    let iOwn = base;
    for (let k = -d; k <= d; k += 2, iDel += 2, iIns += 2, iOwn += 2) {
      const xd = k > -d ? vs[iDel] : sent;
      const xi = k < d ? vs[iIns] : sent;
      // A deletion needs an old line left to delete; an insertion needs
      // a new line left to insert (the reference's own edge rule, kept
      // exactly: it allows the insertion when the new side is exactly
      // consumed, a case that can never win the race to both ends).
      const canDel = xd !== sent && xd < n;
      const canIns = xi !== sent && xi - 1 - k < m;
      if (!canDel && !canIns) {
        vs[iOwn] = sent;
        continue;
      }
      // Further into the old text wins; a tie goes to the deletion.
      x = canDel && (!canIns || xd + 1 >= xi) ? xd + 1 : xi;
      // The snake: every run of lines equal in both, as far as it goes.
      // y moves with x on this diagonal.
      let y = x - k;
      const xLim = n - x < m - y ? n : m - y + x;
      while (x < xLim && a[x] === b[y]) {
        x++;
        y++;
      }
      vs[iOwn] = x;
      if (x === n && k === n - m) return { d, k, vs, sent };
    }
  }
}

/**
 * Walk the winning path back through the history and return its runs:
 * [{ kind, count }] in order, kinds KEEP / DELETE / INSERT, adjacent
 * runs of one kind merged. The walk replays the forward search's own
 * choices, so it recovers the first path to reach both ends, ties and
 * all, rather than any other shortest script.
 */
function backtrack(n, m, found) {
  const { d: D, vs, sent } = found;
  // Runs are found end-first, then reversed.
  const kinds = [];
  const counts = [];
  const push = (kind, count) => {
    const last = kinds.length - 1;
    if (last >= 0 && kinds[last] === kind) counts[last] += count;
    else {
      kinds.push(kind);
      counts.push(count);
    }
  };

  let x = n;
  let y = m;
  let k = n - m;
  for (let d = D; d >= 1; d--) {
    const prev = (d - 1) * (d - 1);
    // A diagonal's two predecessors live on k - 1 and k + 1; at the
    // edges only one exists, and the other slot would read a row that
    // is not this round's, so it is never read.
    const xd = k > -d ? vs[prev + k + d - 2] : sent;
    const xi = k < d ? vs[prev + k + d] : sent;
    const canDel = xd !== sent && xd < n;
    const canIns = xi !== sent && xi - 1 - k < m;
    if (canDel && (!canIns || xd + 1 >= xi)) {
      // The d-th edit was a deletion: the snake after it runs from
      // (xd + 1, xd - (k - 1)) to (x, y), then one old line goes.
      const keep = x - (xd + 1);
      if (keep > 0) push(KEEP, keep);
      push(DELETE, 1);
      x = xd;
      y = xd - (k - 1);
      k = k - 1;
    } else {
      // The d-th edit was an insertion: the snake after it runs from
      // (xi, xi - (k + 1) + 1) to (x, y), then one new line comes in.
      const keep = x - xi;
      if (keep > 0) push(KEEP, keep);
      push(INSERT, 1);
      x = xi;
      y = xi - (k + 1);
      k = k + 1;
    }
  }
  // Whatever the opening snake covered.
  if (x > 0) push(KEEP, x);

  const runs = new Array(kinds.length);
  for (let i = 0, j = kinds.length - 1; i < kinds.length; i++, j--) {
    runs[i] = { kind: kinds[j], count: counts[j] };
  }
  return runs;
}

/**
 * A line as the patch writes it: its op, the line, a newline, and "%" on
 * a line of its own when the line had none.
 */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/**
 * makefun-diff 1.0.0's answer for one case's input, { old, new }.
 */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldLines = splitLines(input.old);
  const newLines = splitLines(input.new);
  const n = oldLines.length;
  const m = newLines.length;
  const [a, b] = internLines(oldLines, newLines);

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  // The edit script of the middle, with the kept ends around it.
  const midN = n - prefix - suffix;
  const midM = m - prefix - suffix;
  let runs;
  if (midN === 0 && midM === 0) {
    runs = [];
  } else {
    const found = myersSearch(a.subarray(prefix, n - suffix), b.subarray(prefix, m - suffix), midN, midM);
    runs = backtrack(midN, midM, found);
  }
  if (prefix > 0) {
    if (runs.length > 0 && runs[0].kind === KEEP) runs[0].count += prefix;
    else runs.unshift({ kind: KEEP, count: prefix });
  }
  if (suffix > 0) {
    const last = runs.length - 1;
    if (last >= 0 && runs[last].kind === KEEP) runs[last].count += suffix;
    else runs.push({ kind: KEEP, count: suffix });
  }

  // The change runs: each a stretch of deletions and insertions between
  // two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = first.o - CONTEXT > 0 ? first.o - CONTEXT : 0;
    const newStart = first.p - (first.o - oldStart);
    const after = n - (last.o + last.dels) < CONTEXT ? n - (last.o + last.dels) : CONTEXT;
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', oldLines[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', oldLines[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', newLines[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', oldLines[at]));
  }
  return out.join('');
}
