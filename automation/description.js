// ── DESCRIPTION MODE ─────────────────────────────────────────────────────────
//
// "Description" in the subject → the body is not just a schedule, it is the
// nurse's account of the episode, and the notes are written from it.
//
// WHY THIS IS PARSED HERE AND NOT BY THE MODEL
//
// Deciding which line is a visit date and which is a sentence about the
// patient is a question with a right answer, and a parser gives the same
// answer every time. A model asked the same question would be right almost
// always, and the day it was wrong a nurse's instruction would silently not
// reach the notes - or a visit date would be read as prose and no note would
// be written for it. Neither failure announces itself.
//
// WHAT IT UNDERSTANDS
//
//   patient's wife does the dressing changes        -> every note
//   he refuses to use the walker                    -> every note
//   10/20: she fell getting out of bed              -> the 10/20 note only
//   10/20 - daughter present, taught fluid limits   -> the 10/20 note only
//   visit 3: MD called about the rash               -> the third note only
//
// Schedule lines are left where they are: the existing extractor still reads
// dates, times and nurse names out of the same body.

/** A line that is only a visit: a date, maybe times, maybe a nurse name. */
const TIME = /\d{1,2}:\d{2}\s*(am|pm)?/i;
const DATE_AT_START = /^\s*(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)\s*/i;
const VISIT_AT_START = /^\s*visit\s*#?\s*(\d{1,2})\b\s*/i;

/**
 * Split an email body into the schedule it already was and the description
 * it now also carries.
 *
 * Returns { general, perDate, perIndex, scheduleLines } where general is the
 * text that applies to every note, perDate maps "MM/DD/YYYY" to text, and
 * perIndex maps a 1-based visit number to text.
 */
export function parseDescription(bodyText, year) {
  const lines = String(bodyText || "").split(/\r?\n/);
  const general = [];
  const perDate = {};
  const perIndex = {};
  const scheduleLines = [];

  for (const raw of lines) {
    const line = raw.replace(/\s+/g, " ").trim();
    if (!line) continue;
    // Signature blocks and quoted replies are not instructions.
    if (/^(>|--\s*$|sent from |thanks|thank you|regards|best)/i.test(line)) continue;

    const byIndex = VISIT_AT_START.exec(line);
    if (byIndex) {
      const rest = prose(line.slice(byIndex[0].length));
      if (rest) {
        const n = Number(byIndex[1]);
        perIndex[n] = perIndex[n] ? perIndex[n] + " " + rest : rest;
        continue;
      }
    }

    const byDate = DATE_AT_START.exec(line);
    if (byDate) {
      const rest = line.slice(byDate[0].length);
      const text = prose(rest);
      // A date followed by times is a visit, not a sentence about one. A date
      // followed by words is the nurse talking about that day.
      if (!text || TIME.test(rest) || !hasWords(text)) {
        scheduleLines.push(line);
        continue;
      }
      const key = normaliseDate(byDate[1], year);
      perDate[key] = perDate[key] ? perDate[key] + " " + text : text;
      continue;
    }

    // A bare count ("9 notes") is a request, not a description.
    if (/^\d{1,2}\s*(notes?|visits?)\b/i.test(line)) { scheduleLines.push(line); continue; }

    general.push(line);
  }

  return {
    general: general.join(" ").trim(),
    perDate,
    perIndex,
    scheduleLines
  };
}

/** Strip a leading separator, so "10/20 - she fell" and "10/20: she fell" agree. */
function prose(text) {
  return String(text || "").replace(/^\s*[-:–—]\s*/, "").trim();
}

/** Three words or more: enough to be a sentence rather than a stray token. */
function hasWords(text) {
  return String(text || "").split(/\s+/).filter(w => /[a-z]{2,}/i.test(w)).length >= 3;
}

/** "10/20" or "10/20/26" -> "10/20/2026", using the episode's year. */
export function normaliseDate(d, year) {
  const m = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/.exec(String(d || "").trim());
  if (!m) return String(d || "").trim();
  const mm = String(Number(m[1])).padStart(2, "0");
  const dd = String(Number(m[2])).padStart(2, "0");
  let yyyy = m[3] || String(year || new Date().getFullYear());
  if (yyyy.length === 2) yyyy = "20" + yyyy;
  return `${mm}/${dd}/${yyyy}`;
}

/** Is there anything here worth sending to the generator? */
export function hasDescription(d) {
  return Boolean(d && (d.general || Object.keys(d.perDate || {}).length || Object.keys(d.perIndex || {}).length));
}

/** One line per instruction, for the reply - so a misreading is visible. */
export function describeWhatWasUnderstood(d) {
  const out = [];
  if (d.general) out.push("Every note: " + d.general);
  for (const [date, text] of Object.entries(d.perDate || {})) out.push(date + ": " + text);
  for (const [n, text] of Object.entries(d.perIndex || {})) out.push("Visit " + n + ": " + text);
  return out;
}
