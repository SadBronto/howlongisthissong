/** A "-word" style exclusion. `field` says where to look: 'any' = title or artist. */
export interface Exclusion {
  field: 'any' | 'title' | 'artist';
  term:  string;   // lowercased, literal text (matched as a substring, no stemming)
}

/** Caps so one query can't fan out into an unbounded pile of NOT LIKE clauses. */
export const MAX_EXCLUSIONS     = 5;
const        MAX_EXCLUSION_LEN  = 60;

export interface ParsedQuery {
  keywords?: string;
  exclusions?: Exclusion[];       // -word, -"two words", -title:word, -artist:word (first MAX_EXCLUSIONS)
  exclusionsOverflow?: boolean;   // true when more than MAX_EXCLUSIONS were typed (extras ignored)
  wildcardToken?: string;         // raw wildcard token (con*, *con, *con*) — worker builds the LIKE pattern
  exactDuration?: number;         // ms — floor of the typed time
  exactDurationWindowMs?: number; // 1000 for M:SS | 100 for M:SS.M | 10 | 1
  minDuration?: number;           // ms — range / open-ended lower bound
  maxDuration?: number;           // ms — range / open-ended upper bound
  raw: string;
  isEmpty: boolean;
}

// Duration token: M:SS or M:SS.mmm (1–3 ms digits)
const DUR = String.raw`\d{1,2}:\d{2}(?:\.\d{1,3})?`;

function parseDurationMs(str: string): number {
  const m = str.match(/^(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?$/);
  if (!m) return 0;
  const base = (parseInt(m[1], 10) * 60 + parseInt(m[2], 10)) * 1000;
  return base + (m[3] ? parseInt(m[3].padEnd(3, '0'), 10) : 0);
}

/** How many ms wide the display "window" is for a typed duration string. */
function windowMsFor(str: string): number {
  const m = str.match(/\.(\d{1,3})$/);
  if (!m) return 1000;
  return Math.pow(10, 3 - m[1].length); // .4→100  .42→10  .423→1
}

/** Given exactDuration + its window, return the [min, max] ms range to query.
 *  looseSecs widens both sides (tolerance slider). */
export function exactDurationRange(
  ms:        number,
  windowMs = 1000,
  looseSecs = 0,
): [number, number] {
  return [ms - looseSecs * 1000, ms + windowMs - 1 + looseSecs * 1000];
}

export function formatDuration(ms: number, showMs = false): string {
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  const base = `${minutes}:${seconds.toString().padStart(2, '0')}`;
  if (!showMs) return base;
  const millis = ms % 1000;
  return `${base}.${millis.toString().padStart(3, '0')}`;
}

export function parseQuery(input: string): ParsedQuery {
  let q = input.trim();
  const result: ParsedQuery = { raw: input, isEmpty: !q };
  if (!q) return result;

  // ── "between X and Y" ──────────────────────────────────────────────────────
  const betweenRe = new RegExp(`between\\s+(${DUR})\\s+and\\s+(${DUR})`, 'i');
  const bm = q.match(betweenRe);
  if (bm) {
    result.minDuration = parseDurationMs(bm[1]);
    result.maxDuration = parseDurationMs(bm[2]) + windowMsFor(bm[2]) - 1;
    q = q.replace(bm[0], '').trim();
  }

  // ── "X to Y" or "X–Y" range ───────────────────────────────────────────────
  if (result.minDuration == null) {
    const rangeRe = new RegExp(`(${DUR})\\s*(?:to|-)\\s*(${DUR})`, 'i');
    const rm = q.match(rangeRe);
    if (rm) {
      result.minDuration = parseDurationMs(rm[1]);
      result.maxDuration = parseDurationMs(rm[2]) + windowMsFor(rm[2]) - 1;
      q = q.replace(rm[0], '').trim();
    }
  }

  // ── ">X" longer-than / "<X" shorter-than (open-ended, can coexist) ────────
  if (result.minDuration == null && result.maxDuration == null) {
    const overRe  = new RegExp(`>\\s*(${DUR})`);
    const underRe = new RegExp(`<\\s*(${DUR})`);
    const om = q.match(overRe);
    const um = q.match(underRe);
    if (om) {
      result.minDuration = parseDurationMs(om[1]);
      q = q.replace(om[0], '').trim();
    }
    if (um) {
      // "<5:00" → exclude the 5:00 window itself
      result.maxDuration = parseDurationMs(um[1]) - 1;
      q = q.replace(um[0], '').trim();
    }
  }

  // ── Single exact duration ─────────────────────────────────────────────────
  if (result.minDuration == null && result.maxDuration == null) {
    const exactRe = new RegExp(`\\b(${DUR})\\b`);
    const em = q.match(exactRe);
    if (em) {
      result.exactDuration      = parseDurationMs(em[1]);
      result.exactDurationWindowMs = windowMsFor(em[1]);
      q = q.replace(em[0], '').trim();
    }
  }

  // ── Exclusions: -word  -"two words"  -title:word  -artist:word ─────────────
  // Runs AFTER the duration steps so a range like "3:00-4:00" has already claimed its
  // dash, and only a dash at the START of a token counts, so "blink-182" is untouched.
  // They're pulled out of the query entirely: they never become FTS keywords.
  const exclusions: Exclusion[] = [];
  let overflow = false;
  q = q.replace(/(^|\s)-(?:(title|artist):)?(?:"([^"]*)"?|(\S+))/gi,
    (_m, lead: string, field: string | undefined, quoted: string | undefined, bare: string | undefined) => {
      const term = (quoted ?? bare ?? '').replace(/["*]/g, '').trim().toLowerCase().slice(0, MAX_EXCLUSION_LEN);
      const f    = (field ? field.toLowerCase() : 'any') as Exclusion['field'];
      // Needs at least one letter/digit, so stray "-", "--" or "-!" are just dropped.
      if (/[\p{L}\p{N}]/u.test(term) && !exclusions.some(e => e.field === f && e.term === term)) {
        if (exclusions.length < MAX_EXCLUSIONS) exclusions.push({ field: f, term });
        else overflow = true;
      }
      return lead;   // keep the whitespace so neighbouring words don't fuse together
    });
  if (exclusions.length) result.exclusions = exclusions;
  if (overflow)          result.exclusionsOverflow = true;

  // Extract the first wildcard token (con*, *con, *con*); the worker converts it
  // to a SQL LIKE pattern. Remaining words stay as normal FTS keywords.
  const words = q.split(/\s+/).filter(w => w && !/^-+$/.test(w));   // also drops stray lone dashes
  q = words.join(' ');
  const wcIdx = words.findIndex(w => w.includes('*'));
  if (wcIdx !== -1) {
    const wc   = words[wcIdx];
    const core = wc.replace(/\*/g, '');   // letters only, for the empty-token guard
    if (core) {
      result.wildcardToken = wc;
      words.splice(wcIdx, 1);
      q = words.join(' ');
    }
  }

  const keywords = q.replace(/\s+/g, ' ').trim();
  if (keywords) result.keywords = keywords;

  return result;
}

/** Quote each word so the FTS5 MATCH treats them as literal terms (ANDed together),
 *  stripping characters that are FTS operators. Used by the search worker. */
export function sanitizeForFts(input: string): string {
  return input
    .replace(/["""*()\[\]^~]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(w => `"${w.replace(/"/g, '')}"`)
    .join(' ');
}
