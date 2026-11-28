// ── Nursing automation worker ────────────────────────────────────────────────
// Every 5 minutes:
//   1. Check Gmail for unread emails with a PDF attachment
//   2. Download the PDF
//   3. Claude extracts the agency name from the PDF
//   4. Claude reads the email body -> nurse name, all dates, all times
//   5. Puppeteer opens the generator site, uploads PDF, fills fields,
//      selects all dates, fills times, clicks Generate, waits, gets files
//   6. Reply to the original email with all generated PDFs attached
//   7. Mark the email as read
import {
  getGmail,
  findUnreadWithPdf,
  getMessageDetails,
  replyWithAttachments,
  markRead,
  findBatchInThread
} from "./gmail.js";
import { readBatchFromPdf } from "./batchstore.js";
import { extractAgencyName, extractVisitsFromEmail, splitTime, extractInjectionOrders, extractDischarge } from "./extract.js";
import { runGenerator, renderCorrectedBatch, mergePdfs } from "./generator.js";
import { parseCorrectionInstructions, applyCorrections, summarizeBatch } from "./correction.js";
import { mapNotesPdf, splicePages, summarizePages, classifyPdfs } from "./pagesplice.js";
import { parseDescription, hasDescription, describeWhatWasUnderstood } from "./description.js";

const POLL_INTERVAL_MS = 2 * 60 * 1000; // 2 minutes
const GENERATOR_URL = process.env.GENERATOR_URL;

// Avoid double-processing within a single process lifetime.
const processed = new Set();

function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

// How many PDF pages the model will read in one request. A merge over this is
// abandoned rather than cut short.
const MAX_SOURCE_PAGES = 95;

// Filenames our own generated notes arrive with. Feeding one back into the
// generator would write notes about notes, so they are never source material.
const OUR_OUTPUT = /^notes?[-_]/i;

/**
 * The clinical documents attached to a request, in the order the generator
 * should read them.
 *
 * The 485 leads, because the Plan of Care extraction reads from the front and
 * must find the plan of care there - not page one of a nurse communication
 * note. Everything else follows in the order it was attached, which is the
 * order the sender thought about them in.
 */
function sourceDocuments(msg) {
  const all = (msg.pdfs || []).filter(p => p && p.buffer && !OUR_OUTPUT.test(p.filename || ""));
  if (!all.length) return msg.pdf ? [msg.pdf] : [];
  const rank = (name) => {
    const f = String(name || "");
    if (/485/.test(f)) return 0;                       // the plan of care itself
    if (/\b(poc|plan[-_ ]?of[-_ ]?care)\b/i.test(f)) return 1;
    if (/487|order/i.test(f)) return 2;                // orders amend the plan
    return 3;                                          // everything else as sent
  };
  return [...all].sort((a, b) => rank(a.filename) - rank(b.filename));
}

/** MM/DD/YYYY as a sortable number. 0 when it is not a date. */
function dateValue(mdY) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(mdY || "").trim());
  if (!m) return 0;
  return Number(m[3]) * 10000 + Number(m[1]) * 100 + Number(m[2]);
}

// Build the generator's date list + times map + per-date nurse map from visits.
// One visit entry = one date/time + one nurse name + one generated note.
function buildScheduleInputs(visits) {
  const dates = [];
  const times = {};
  const nurses = {};
  for (const v of visits) {
    if (!v.date) continue;
    const dk = v.date.trim();
    dates.push(dk);
    const tin = splitTime(v.timeIn);
    const tout = splitTime(v.timeOut);
    times[dk] = {
      inH: tin.h, inM: tin.m, inAP: tin.ap,
      outH: tout.h, outM: tout.m, outAP: tout.ap
    };
    if (v.nurseName) nurses[dk] = v.nurseName;
  }
  // de-dup dates while keeping times/nurses
  return { dates: [...new Set(dates)], times, nurses };
}

// ── CORRECTION WORKFLOW ────────────────────────────────────────────────────
// Locate the original note batch, let Claude reason about what to change,
// apply it, re-render, and reply. Never guesses: if the batch can't be found
// or an instruction is ambiguous, it replies with a clear error instead.
async function processCorrection(gmail, msg) {
  const replyErr = async (text) => {
    await replyWithAttachments(gmail, msg, { text: `${text}\n\n— Automated Clinical Note Generator`, attachments: [] });
    log(`  Correction not applied: ${text.split("\n")[0]}`);
  };

  // 1. Find the original notes. Our generated PDFs carry the structured batch
  //    hidden in their metadata, so check any PDF attached here first, then
  //    fall back to the most recent generated PDF in this thread.
  let batch = null;
  for (const p of (msg.pdfs || [])) {
    batch = await readBatchFromPdf(p.buffer);
    if (batch) { log(`  Recovered note batch from attached "${p.filename}".`); break; }
  }
  if (!batch) {
    batch = await findBatchInThread(gmail, msg.threadId, readBatchFromPdf);
    if (batch) log(`  Recovered note batch from a PDF earlier in this thread.`);
  }
  // No stored batch? Fall back to PAGE-SPLICE: correct an already-delivered PDF
  // by regenerating only the affected pages and swapping them back in.
  if (!batch || !Array.isArray(batch.notes) || !batch.notes.length) {
    const { notesPdf, pocPdf } = classifyPdfs(msg.pdfs || []);
    if (notesPdf) {
      log(`  No stored batch — using page-splice on attached "${notesPdf.filename}".`);
      return processCorrectionBySplice(gmail, msg, notesPdf, pocPdf, replyErr);
    }
    return replyErr(
      "Cannot apply correction: no generated notes were found for this request.\n\n" +
      "Either reply to the email that delivered the notes PDF, or attach that PDF (together with the CMS-485/487 " +
      "if it was generated before this feature existed) so the corrected pages can be rebuilt."
    );
  }
  log(`  Original batch: ${batch.notes.length} note(s).`);

  // 2. Ask Claude which notes each instruction targets and what changes.
  let parsed;
  try {
    parsed = await parseCorrectionInstructions(msg.bodyText || "", summarizeBatch(batch));
  } catch (err) {
    return replyErr(`Cannot apply correction: the instructions could not be interpreted (${err.message}). Please restate the correction with the visit date, time, and what should change.`);
  }
  log(`  Parsed corrections: ${parsed.changes.length} change(s)${parsed.regenerateAll ? " (regenerate all requested)" : ""}.`);

  if (!parsed.changes.length) {
    const problems = [...parsed.ambiguous, ...parsed.unmatched];
    return replyErr(
      "Cannot apply correction: no note matched the instructions." +
      (problems.length ? `\n\n${problems.join("\n")}` : "") +
      "\n\nPlease include the visit date (and time if that date has two visits) with each correction."
    );
  }

  // 3. Apply, with narrative rewritten so each note stays internally consistent.
  const { notes, applied, errors } = await applyCorrections(batch, parsed);
  const corrected = { ...batch, notes };

  // 4. Re-render. Only the touched notes unless the change is global.
  const touched = [...new Set(parsed.changes.map(c => c.noteIndex).filter(i => typeof i === "number"))].sort((a, b) => a - b);
  const globalChange = parsed.regenerateAll || parsed.changes.some(c => c?.fields?.discharge != null);
  const onlyIdx = (!globalChange && touched.length && touched.length <= 2) ? touched : null;

  let rendered;
  try {
    rendered = await renderCorrectedBatch(GENERATOR_URL, corrected, onlyIdx);
  } catch (err) {
    return replyErr(`Cannot apply correction: the corrected notes could not be rendered (${err.message}).`);
  }

  // 5. Reply with the corrected PDF + the refreshed batch sidecar.
  let text = `Hello,\n\nCorrections applied${parsed.summary ? ` — ${parsed.summary}` : ""}.\n\n`;
  text += applied.length ? `Applied:\n${applied.map(a => "• " + a).join("\n")}\n\n` : "";
  if (errors.length) text += `⚠️ Not applied:\n${errors.map(e => "• " + e).join("\n")}\n\n`;
  text += onlyIdx
    ? `Attached: the ${rendered.noteCount} corrected note(s) only. All other notes are unchanged.\n\n`
    : `Attached: the full corrected batch (${rendered.noteCount} notes).\n\n`;
  text += `— Automated Clinical Note Generator`;

  // The corrected batch rides inside the PDF's metadata — no extra file.
  await replyWithAttachments(gmail, msg, { text, attachments: rendered.pdfs });
  log(`  Replied with corrected PDF (${rendered.noteCount} note(s))${errors.length ? `, ${errors.length} issue(s) reported` : ""}.`);
}

// ── PAGE-SPLICE CORRECTION ──────────────────────────────────────────────────
// For notes already delivered as a PDF. Reads the PDF to find which page holds
// which visit, regenerates ONLY the corrected notes, and swaps those pages back
// into the original file. Untouched pages are copied verbatim, so previously
// approved notes cannot drift.
async function processCorrectionBySplice(gmail, msg, notesPdf, pocPdf, replyErr) {
  // 1. Which page is which visit?
  let map;
  try {
    map = await mapNotesPdf(notesPdf.buffer);
  } catch (err) {
    return replyErr(`Cannot apply correction: the attached notes PDF could not be read (${err.message}). Please attach the generated notes PDF produced by this system.`);
  }
  log(`  Page map: ${map.pages.length} note page(s) for ${map.patient || "(unknown patient)"}.`);

  // 2. Which pages do the instructions target, and what changes?
  let parsed;
  try {
    parsed = await parseCorrectionInstructions(msg.bodyText || "", summarizePages(map));
  } catch (err) {
    return replyErr(`Cannot apply correction: the instructions could not be interpreted (${err.message}). Please restate with the visit date, time, and what should change.`);
  }
  const problems = [...parsed.ambiguous, ...parsed.unmatched];
  if (!parsed.changes.length) {
    return replyErr(
      "Cannot apply correction: no note page matched the instructions." +
      (problems.length ? `\n\n${problems.join("\n")}` : "") +
      "\n\nPlease include the visit date (and time if that date has two visits) with each correction."
    );
  }

  // 3. Rebuilding a page needs the Plan of Care.
  if (!pocPdf) {
    return replyErr(
      "Cannot apply correction: the CMS-485/487 was not attached.\n\n" +
      "To correct pages of an already-generated PDF, attach BOTH the notes PDF and the 485/487 — the corrected pages are " +
      "rebuilt from the Plan of Care so they stay clinically consistent."
    );
  }

  // 4. Regenerate ONLY the affected visits, carrying the original nurse/times.
  const affected = [];
  for (const c of parsed.changes) {
    const src = map.pages[c.noteIndex];
    if (!src) { problems.push(`Cannot apply correction: no note found for ${c.date || "(unspecified date)"}${c.time ? " " + c.time : ""}.`); continue; }
    if (affected.some(a => a.src.page === src.page)) continue;   // merge dup instructions per page
    affected.push({ src, fields: { ...(c.fields || {}) } });
  }
  // Fold any additional instructions for the same page together.
  for (const c of parsed.changes) {
    const hit = affected.find(a => a.src === map.pages[c.noteIndex]);
    if (hit) Object.assign(hit.fields, c.fields || {});
  }
  if (!affected.length) return replyErr("Cannot apply correction: none of the requested dates matched a page in the attached PDF.\n\n" + problems.join("\n"));

  affected.sort((a, b) => a.src.page - b.src.page);
  log(`  Correcting ${affected.length} page(s): ${affected.map(a => `p${a.src.page} (${a.src.date})`).join(", ")}`);

  const visits = affected.map(a => ({
    date: a.src.date,
    timeIn: a.fields.timeIn || a.src.timeIn || "",
    timeOut: a.fields.timeOut || a.src.timeOut || "",
    nurseName: a.fields.nurseName || a.src.nurse || ""
  }));
  const nurses = {};
  for (const v of visits) if (v.nurseName) nurses[v.date] = v.nurseName;

  const bid = /\bBID\b/i.test(msg.subject || "");
  const wound = /\bwound\b/i.test(msg.subject || "");

  let gen;
  try {
    gen = await runGenerator({
      url: GENERATOR_URL, pdfBuffer: pocPdf.buffer, pdfFilename: pocPdf.filename,
      agencyName: map.agencyName || "", nurseName: visits[0]?.nurseName || "",
      visits, nurses, bid, wound
    });
  } catch (err) {
    return replyErr(`Cannot apply correction: the corrected pages could not be regenerated (${err.message}).`);
  }
  if (!gen.batch || !gen.batch.notes?.length) {
    return replyErr("Cannot apply correction: the corrected pages could not be regenerated from the attached 485/487.");
  }

  // 5. Pair each regenerated note with its source page by DATE (+ time when the
  //    date repeats), never by position — the splice must not shuffle pages.
  const hhmm = t => String(t || "").replace(/\s+/g, "").toUpperCase();
  const pairFor = (n) => {
    const sameDate = affected.filter(a => a.src.date === n.dk);
    if (sameDate.length === 1) return sameDate[0];
    return sameDate.find(a => hhmm(a.fields.timeIn || a.src.timeIn) === hhmm(n.timeIn)) || sameDate[0] || null;
  };

  // Restore each page's ORIGINAL topic/pain (so the episode's progression is
  // preserved), then layer the user's corrections on top and rewrite the text.
  const pageOrder = [];      // original 0-based page index, aligned to note order
  const smallChanges = [];
  gen.batch.notes.forEach((n, k) => {
    const a = pairFor(n);
    if (!a) { pageOrder.push(-1); return; }
    pageOrder.push(a.src.page - 1);
    const fields = {};
    if (a.src.topic) fields.topic = a.src.topic;
    if (a.src.painLevel != null) fields.painLevel = a.src.painLevel;
    Object.assign(fields, a.fields);            // user's corrections win
    smallChanges.push({ noteIndex: k, date: n.dk, time: n.timeIn, fields });
  });
  if (pageOrder.some(p => p < 0)) {
    return replyErr("Cannot apply correction: a regenerated note could not be matched back to a page in the original PDF. Please specify each correction with its exact visit date and time.");
  }
  const { notes: fixedNotes, applied, errors } = await applyCorrections(gen.batch, { changes: smallChanges, ambiguous: [], unmatched: [] });

  // 6. Render the corrected notes and splice them into the original PDF.
  let rendered, splicedBuffer;
  try {
    rendered = await renderCorrectedBatch(GENERATOR_URL, { ...gen.batch, notes: fixedNotes });
    splicedBuffer = await splicePages(notesPdf.buffer, rendered.pdfs[0].buffer, pageOrder);
  } catch (err) {
    return replyErr(`Cannot apply correction: the corrected pages could not be merged into the original PDF (${err.message}).`);
  }

  const outName = notesPdf.filename.replace(/\.pdf$/i, "") + "-CORRECTED.pdf";
  let text =
    `Hello,\n\nCorrected ${affected.length} page(s) in "${notesPdf.filename}"${parsed.summary ? ` — ${parsed.summary}` : ""}.\n\n` +
    (applied.length ? `Applied:\n${applied.map(a => "• " + a).join("\n")}\n\n` : "") +
    (errors.length || problems.length ? `⚠️ Not applied:\n${[...problems, ...errors].map(e => "• " + e).join("\n")}\n\n` : "") +
    `Attached is the COMPLETE file with only those pages replaced — every other page is the original, unchanged.\n\n` +
    `— Automated Clinical Note Generator`;

  await replyWithAttachments(gmail, msg, {
    text,
    attachments: [{ filename: outName, buffer: splicedBuffer }]
  });
  log(`  Replied with spliced PDF "${outName}" (${affected.length} page(s) replaced).`);
}

async function processMessage(gmail, messageRef) {
  if (processed.has(messageRef.id)) return;

  const msg = await getMessageDetails(gmail, messageRef.id);

  // ── CORRECTION MODE ─────────────────────────────────────────────────────
  // Subject contains "correction" (any case) -> the body is correction
  // instructions for notes we already generated, NOT a new-notes request.
  if (/correction/i.test(msg.subject || "")) {
    log(`Processing CORRECTION email from ${msg.from} — "${msg.subject}"`);
    processed.add(msg.id);
    await markRead(gmail, msg.id);
    await processCorrection(gmail, msg);
    return;
  }

  if (!msg.pdf) {
    log(`Message ${messageRef.id} has no PDF attachment after inspection — skipping.`);
    return;
  }

  // Never re-process our OWN generated notes (their filename looks like
  // "Note-PATIENT-MM-DD-YYYY-....pdf"). This prevents a reply loop where the
  // robot picks up the notes it just sent and treats them as a new 485.
  if (/^Notes?-.+?-\d{2}-\d{2}-\d{4}|^Notes-(CORRECTED-)?.+-\d+-(visits|notes?)\.pdf$/i.test(msg.pdf.filename || "")) {
    log(`Attachment "${msg.pdf.filename}" is a generated note (our own output) — skipping + marking read.`);
    await markRead(gmail, msg.id);
    return;
  }

  log(`Processing email from ${msg.from} — "${msg.subject}" (PDF: ${msg.pdf.filename})`);

  // ── LOCK IMMEDIATELY ────────────────────────────────────────────────────
  // Generation takes several minutes; mark the email read + record it NOW so a
  // second poll (or a duplicate worker) can't grab the same email and generate
  // everything a second time. This is what prevents duplicate sends.
  processed.add(msg.id);
  await markRead(gmail, msg.id);

  // 3. Agency name from the PDF.
  const agencyName = await extractAgencyName(msg.pdf.buffer);
  log(`  Agency: ${agencyName || "(none found)"}`);

  // 4. Nurses + visits from the email body (each visit may have its own nurse).
  // Log exactly what text we parsed - when nothing is found this shows
  // immediately whether the body arrived at all.
  const bodyPreview = String(msg.bodyText || "").replace(/\s+/g, " ").trim().slice(0, 200);
  log(`  Email body (first 200 chars): ${bodyPreview || "(EMPTY)"}`);
  let { nurseName, visits, noteCount: requestedNotes = 0 } = await extractVisitsFromEmail(msg.bodyText || "", msg.subject || "");
  const uniqueNurses = [...new Set(visits.map(v => v.nurseName).filter(Boolean))];
  log(`  Default nurse: ${nurseName || "(none)"} · Visits: ${visits.length} · Nurses on schedule: ${uniqueNurses.join(", ") || "(none)"}`);
  if (!visits.length && !requestedNotes) {
    // Do NOT fail silently: the email is already marked read, so say why.
    const NL = String.fromCharCode(10);
    const why = [
      "Hello,", "",
      "No notes were generated because the email body did not contain any visit dates,",
      "and no note count either.", "",
      "Send either:", 
      "  - the visit dates (and times), one per line, or",
      "  - how many notes you need, e.g. \"9 notes\" (the DATE and TIME fields are left blank).", "",
      "For reference, this is the message text that was received:",
      "  " + (bodyPreview || "(the message body was empty)"), "",
      "- Automated Clinical Note Generator"
    ].join(NL);
    await replyWithAttachments(gmail, msg, { text: why, attachments: [] });
    log("  No dates and no note count — replied asking for dates or a count.");
    return;
  }
  if (!visits.length) {
    log(`  No dates given — email asked for ${requestedNotes} note(s); DATE/TIME will be left blank.`);
  }

  // Keep the FULL visit list (AM+PM duplicates preserved for BID). Build a
  // per-date nurse map, and a unique-date list for logging/reply text.
  const nurses = {};
  for (const v of visits) { if (v.nurseName) nurses[v.date] = v.nurseName; }
  let dates = [...new Set(visits.map(v => v.date))];
  log(`  Visits: ${visits.length} across ${dates.length} date(s): ${dates.join(", ")}`);

  // "BID" in the email SUBJECT → generate as a BID patient (AM/PM pairs share a note).
  const bid = /\bBID\b/i.test(msg.subject || "");
  if (bid) log(`  "BID" in subject → BID Patient mode ON.`);

  // "Wound" in the email SUBJECT → wound care notes mode. "Wound BID" turns on both.
  const wound = /\bwound\b/i.test(msg.subject || "");
  if (wound) log(`  "Wound" in subject → Wound mode ON.`);

  // ── "DESCRIPTION" IN THE SUBJECT ────────────────────────────────────────
  //
  // The body stops being only a schedule and becomes the nurse's account of
  // the episode: what the family does, what the patient refuses, what
  // happened on the 20th. A 485 says what was ORDERED; only the person who
  // was in the house knows what actually happened, and until now there was
  // nowhere for them to say it.
  //
  // Built like correction mode, which already works this way, and parsed by
  // description.js rather than by a model - see the note there.
  const descriptionMode = /\bdescription\b/i.test(msg.subject || "");
  let description = null;
  if (descriptionMode) {
    const year = Number((dates[0] || "").split("/")[2]) || new Date().getFullYear();
    const parsed = parseDescription(msg.bodyText || "", year);
    if (hasDescription(parsed)) {
      description = parsed;
      log(`  "Description" in subject → ${describeWhatWasUnderstood(parsed).length} instruction(s) from the body:`);
      for (const line of describeWhatWasUnderstood(parsed)) log(`      ${line}`);
    } else {
      // Asked for and not given: say so rather than generating notes that
      // ignore the mode the sender deliberately chose.
      const NL = String.fromCharCode(10);
      await replyWithAttachments(gmail, msg, { text: [
        "Hello,", "",
        "No notes were generated. The subject asked for Description mode, but the message body contained",
        "only visit dates - there was nothing describing the patient or the episode.", "",
        "Write what should be in the notes, in your own words, for example:", "",
        "  Patient's wife does all the dressing changes, he refuses to use the walker.",
        "  10/20: she fell getting out of bed, MD notified, no injury",
        "  visit 3: daughter present, taught fluid restriction", "",
        "Anything without a date applies to every note.", "",
        "- Automated Clinical Note Generator"
      ].join(NL), attachments: [] });
      log("  Description mode with no description in the body — replied.");
      return;
    }
  }

  // "Word" in the SUBJECT → deliver an editable .docx instead of a PDF.
  const word = /\bword\b/i.test(msg.subject || "");
  if (word) log(`  "Word" in subject → Word (.docx) output.`);

  // "Injection" / "Infusion" in the SUBJECT (bare "IV" is deliberately NOT a
  // trigger: it would collide with "Stage IV" in wound subjects) → read EVERY attached document,
  // find what has to be injected or infused, and build the notes around that order.
  const injectionMode = /(^|[^a-z])(injections?|infusions?)([^a-z]|$)/i.test(msg.subject || "");
  let injection = null;
  let genPdfBuffer = msg.pdf.buffer;
  let genPdfName = msg.pdf.filename;

  // ── EVERY ATTACHED DOCUMENT, NOT JUST THE 485 ───────────────────────────
  //
  // A 485 says what was ORDERED. It does not say the wound opened last week,
  // that the family was taught to use the lift, or that the physician changed
  // the dressing frequency on Tuesday - those live in nurse communication
  // notes, the 487, physician orders, wound sheets. Notes written from the
  // 485 alone cannot mention any of it.
  //
  // So every clinical document attached to the request is merged and handed
  // to the generator, 485 first. This is not new machinery: injection mode
  // has worked this way for months, and all that changes here is that it no
  // longer takes the word "Injection" in a subject line to turn it on.
  //
  // Guards, each for a reason:
  //   - our own generated notes are never fed back in (reply loop);
  //   - the 485 goes first, because the Plan of Care extraction reads the
  //     first pages and must not find a communication note there;
  //   - a merge over the model's page limit is abandoned, not truncated -
  //     half a document is worse than one document;
  //   - "485 only" in the subject keeps the old single-document behaviour.
  const docs = sourceDocuments(msg);
  const onlyPoc = /\b(485|poc)\s*only\b|\bonly\s*(the\s*)?(485|poc)\b/i.test(msg.subject || "");
  let documentsUsed = [msg.pdf.filename];

  if (injectionMode) {
    log(`  "Injection" in subject → reading ${docs.length} attached document(s) for injection/IV orders.`);
    injection = await extractInjectionOrders(docs);
    if (!injection.found) {
      const NL = String.fromCharCode(10);
      const text = [
        "Hello,", "",
        "No notes were generated. The subject asked for injection/IV notes, but no ACTIVE injectable or IV order",
        "was found in the attached document(s):",
        ...docs.map(d => "  - " + d.filename), "",
        injection.notes ? "Details: " + injection.notes : "",
        "",
        "Please attach the document that contains the injection/IV order (for example the 487, physician orders,",
        "or infusion/pharmacy orders) and send again - or remove the word Injection from the subject to get",
        "regular notes.", "",
        "- Automated Clinical Note Generator"
      ].join(NL);
      await replyWithAttachments(gmail, msg, { text, attachments: [] });
      log("  No active injectable/IV order found in the attached documents — replied.");
      return;
    }
    const injLine = [injection.name, injection.dose, injection.route, injection.frequency].filter(Boolean).join(" ");
    log(`  Injection order: ${injLine}${injection.access ? " via " + injection.access : ""}${injection.source ? " (source: " + injection.source + ")" : ""}`);
  }

  // ── DID CARE END? ───────────────────────────────────────────────────────
  //
  // Asked only when something besides the 485 is attached, so a plain 485
  // request behaves exactly as it always has. See extractDischarge() for the
  // case this exists for: a discharge summary saying the patient had died,
  // sent with a month of visit dates.
  let discharge = null;
  if (docs.length > 1 && !onlyPoc) {
    discharge = await extractDischarge(docs);
    if (discharge.disciplineOnly) {
      log(`  ${discharge.disciplineOnly} discharge only — nursing continues, no date limit applied.`);
    } else if (discharge.ended && !discharge.date) {
      // The documents say care ended and will not say when. Refusing is the
      // only safe answer: any date chosen here could invent a visit.
      const NL = String.fromCharCode(10);
      await replyWithAttachments(gmail, msg, { text: [
        "Hello,", "",
        "No notes were generated. One of the attached documents says home health services ended,",
        "but it does not give a date, so there is no safe way to tell which of the requested visits",
        "happened before it.", "",
        discharge.quote ? 'The document says: "' + discharge.quote + '"' : "",
        discharge.source ? "Document: " + discharge.source : "",
        "",
        "Please resend with the end-of-care date, or send only the 485 and the dates to document.", "",
        "- Automated Clinical Note Generator"
      ].filter(s => s !== null).join(NL), attachments: [] });
      log(`  Documents say care ended but give no date — replied without generating.`);
      return;
    } else if (discharge.ended) {
      log(`  Care ended ${discharge.date}${discharge.reason ? " (" + discharge.reason + ")" : ""} per ${discharge.source || "an attached document"}.`);
    }
  }

  // Visits after the end of care are not visits. They are dropped here, before
  // the generator sees them, and named in the reply.
  let droppedAfterDischarge = [];
  if (discharge && discharge.ended && discharge.date) {
    const end = dateValue(discharge.date);
    const kept = visits.filter(v => !v.date || dateValue(v.date) <= end);
    droppedAfterDischarge = [...new Set(visits.filter(v => v.date && dateValue(v.date) > end).map(v => v.date))];
    if (!kept.length) {
      const NL = String.fromCharCode(10);
      await replyWithAttachments(gmail, msg, { text: [
        "Hello,", "",
        "No notes were generated. Every requested visit date falls AFTER home health services ended on " +
          discharge.date + (discharge.reason ? " (" + discharge.reason + ")" : "") + ".", "",
        "Requested dates: " + dates.join(", "),
        discharge.quote ? 'The document says: "' + discharge.quote + '"' : "",
        discharge.source ? "Document: " + discharge.source : "",
        "",
        "A visit cannot be documented after care ended. Please check the dates and resend.", "",
        "- Automated Clinical Note Generator"
      ].filter(Boolean).join(NL), attachments: [] });
      log(`  All ${dates.length} requested date(s) fall after ${discharge.date} — nothing generated.`);
      return;
    }
    if (droppedAfterDischarge.length) {
      log(`  Dropping ${droppedAfterDischarge.length} date(s) after ${discharge.date}: ${droppedAfterDischarge.join(", ")}`);
      visits = kept;
      dates = [...new Set(visits.map(v => v.date))];
    }
  }

  if (docs.length > 1 && onlyPoc) {
    log(`  "485 only" in subject → ignoring ${docs.length - 1} other document(s).`);
  } else if (docs.length > 1) {
    const merged = await mergePdfs(docs.map(d => d.buffer));
    if (merged.pageCount > 0 && merged.pageCount <= MAX_SOURCE_PAGES) {
      genPdfBuffer = merged.buffer;
      genPdfName = "all-documents.pdf";
      documentsUsed = docs.map(d => d.filename);
      log(`  Reading ${docs.length} document(s) (${merged.pageCount} pages): ${documentsUsed.join(", ")}`);
    } else {
      // Deliberately the 485 alone rather than a truncated merge: notes built
      // from half a document are worse than notes built from the plan of care.
      log(`  ${docs.length} documents come to ${merged.pageCount} pages, over the ${MAX_SOURCE_PAGES}-page limit — using "${msg.pdf.filename}" alone.`);
    }
  }

  // 5. Drive the generator site -> ONE merged PDF (+ any dates skipped for cert period).
  const { pdfs, noteCount = 0, skippedDates = [], certPeriod = { start: "", end: "" }, batch = null, conflicts = [] } = await runGenerator({
    url: GENERATOR_URL,
    pdfBuffer: genPdfBuffer,
    pdfFilename: genPdfName,
    agencyName,
    nurseName,
    visits,
    nurses,
    bid,
    wound,
    word,
    requestedNotes,
    injection,
    description,
    // The last note becomes the discharge note. The generator has always been
    // able to do this - it was a checkbox a person ticked, and nothing the
    // worker could reach, so an emailed request could never produce one.
    discharge: discharge && discharge.ended && discharge.date ? discharge : null
  });

  const certLabel = (certPeriod.start || certPeriod.end)
    ? `${certPeriod.start || "?"} – ${certPeriod.end || "?"}`
    : "the certification period on the 485";

  // 6. Reply.
  const nurseLabel = uniqueNurses.length > 1
    ? `nurses ${uniqueNurses.join(", ")}`
    : (uniqueNurses[0] || nurseName || "the nurse");

  if (pdfs.length === 0) {
    // Every visit date is outside the cert period — nothing generated.
    const text =
      `Hello,\n\nNo clinical notes were generated. All requested visit date(s) fall OUTSIDE the ` +
      `certification period of this 485 (${certLabel}).\n\n` +
      `Requested dates: ${dates.join(", ")}\n\n` +
      `Please check that the correct 485 was attached, or that the visit dates match the cert period, and resend.\n\n` +
      `— Automated Clinical Note Generator`;
    await replyWithAttachments(gmail, msg, { text, attachments: [] });
    log(`  Replied: all dates outside cert period (${certLabel}). No notes generated.`);
  } else {
    // One merged PDF, or one Word file per visit (oldest → newest).
    let text =
      `Hello,\n\n` +
      (word
        ? `Attached ${pdfs.length === 1 ? "is 1 Word document" : "are " + pdfs.length + " Word documents, one per visit,"} for the ${noteCount} generated clinical note${noteCount > 1 ? "s" : ""} `
        : `Attached is 1 combined PDF containing the ${noteCount} generated clinical note${noteCount > 1 ? "s" : ""} `) +
      `for ${nurseLabel}${agencyName ? " (" + agencyName + ")" : ""}${bid ? " (BID patient)" : ""}.\n\n` +
      (requestedNotes && !dates.length
        ? `No dates were given, so the DATE and TIME IN/OUT fields were left blank on each note.
`
        : `Visit dates generated (oldest -> newest): ${dates.filter(d => !skippedDates.includes(d)).join(", ")}
`);
    if (skippedDates.length) {
      text +=
        `\n⚠️ The following date(s) were NOT generated because they fall OUTSIDE the ` +
        `certification period (${certLabel}):\n${skippedDates.join(", ")}\n`;
    }
    if (description) {
      text += String.fromCharCode(10) + "Written from your description:" + String.fromCharCode(10);
      for (const line of describeWhatWasUnderstood(description)) {
        text += "  - " + line + String.fromCharCode(10);
      }
      if (conflicts.length) {
        // Flagged, never resolved silently. The notes were generated; a
        // person decides which source is right.
        text += String.fromCharCode(10) +
          "CHECK THESE - your description and the 485 disagree:" + String.fromCharCode(10);
        for (const c of conflicts) {
          text += "  - " + (c.what || "disagreement") +
            (c.nurse ? String.fromCharCode(10) + "      you wrote: " + c.nurse : "") +
            (c.plan ? String.fromCharCode(10) + "      the 485 says: " + c.plan : "") +
            String.fromCharCode(10);
        }
        text += "  The notes were written from the 485 where they conflict. Reply with " +
          "\"Correction\" if that is wrong." + String.fromCharCode(10);
      }
    }
    if (discharge && discharge.ended && discharge.date) {
      text += String.fromCharCode(10) +
        "Home health services ended " + discharge.date +
        (discharge.reason ? " (" + discharge.reason + ")" : "") +
        (discharge.source ? ", per " + discharge.source : "") + ". " +
        "The last note is written as the discharge visit." + String.fromCharCode(10);
      if (droppedAfterDischarge.length) {
        text += String.fromCharCode(10) +
          "NOT generated - these date(s) fall after care ended: " +
          droppedAfterDischarge.join(", ") + String.fromCharCode(10);
      }
    }
    if (documentsUsed.length > 1) {
      // Said out loud in the reply, because a nurse reading a note needs to
      // know what it was written from. Silence here would leave them unable
      // to tell a note informed by their communication note from one that
      // only ever saw the 485.
      text += String.fromCharCode(10) + "Written from " + documentsUsed.length +
        " documents: " + documentsUsed.join(", ") + "." + String.fromCharCode(10);
    }
    if (injection && injection.found) {
      const injUsed = [injection.name, injection.dose, injection.route, injection.frequency, injection.duration].filter(Boolean).join(" ");
      text += String.fromCharCode(10) + "Injection/IV order documented in every note: " + injUsed +
        (injection.access ? " via " + injection.access : "") +
        (injection.source ? " (source: " + injection.source + ")" : "") + "." + String.fromCharCode(10);
    }
    text += word
      ? `
This is an editable Word document. Note: email corrections work from the PDF version — if you may need corrections later, resend without "Word" in the subject to get a PDF copy too.
`
      : `
To correct any of these notes, just reply to this email with "Correction" in the subject and say what should change.
`;
    text += `\n— Automated Clinical Note Generator`;
    // Single clean attachment: the batch data is hidden inside the PDF itself.
    await replyWithAttachments(gmail, msg, { text, attachments: pdfs });
    log(`  Replied with 1 ${word ? "Word doc" : "merged PDF"} (${noteCount} note${noteCount > 1 ? "s" : ""})${batch && !word ? " [batch embedded]" : ""}.${skippedDates.length ? ` Skipped ${skippedDates.length} out-of-period date(s).` : ""}`);
  }

  // Already marked read + recorded up front (see LOCK above).
  log(`  Done.`);
}

// Tell the sender when a request could not be completed. Without this a crash
// leaves the email marked read and the user waiting for a reply that never comes.
async function notifyFailure(gmail, messageId, err) {
  try {
    const msg = await getMessageDetails(gmail, messageId);
    const NL = String.fromCharCode(10);
    const text = [
      "Hello,", "",
      "Your request could not be completed.", "",
      "Reason: " + (err && err.message ? err.message : "unknown error"), "",
      "Nothing was generated for this email. Please check the attachment and the visit dates",
      "(or note count) and send it again. If this keeps happening, forward this message so the",
      "error above can be investigated.", "",
      "- Automated Clinical Note Generator"
    ].join(NL);
    await replyWithAttachments(gmail, msg, { text, attachments: [] });
    log(`  Sent failure notice to ${msg.from}.`);
  } catch (e) {
    log(`  Could not send failure notice: ${e.message}`);
  }
}

async function pollOnce() {
  const gmail = getGmail();
  const messages = await findUnreadWithPdf(gmail);
  if (!messages.length) {
    log("No unread emails with PDF attachments.");
    return;
  }
  log(`Found ${messages.length} candidate email(s).`);
  for (const ref of messages) {
    try {
      await processMessage(gmail, ref);
    } catch (err) {
      log(`ERROR processing ${ref.id}: ${err.message}`);
      // A failure must never be silent: the email was already marked read, so
      // without this the request would just vanish with no reply.
      await notifyFailure(gmail, ref.id, err);
    }
  }
}

async function main() {
  if (!GENERATOR_URL) {
    console.error("FATAL: GENERATOR_URL is not set.");
    process.exit(1);
  }
  log(`Worker started. Polling every ${POLL_INTERVAL_MS / 60000} min. Generator: ${GENERATOR_URL}`);

  // Run immediately, then on an interval. Guard against overlapping runs.
  let running = false;
  const tick = async () => {
    if (running) { log("Previous poll still running — skipping this tick."); return; }
    running = true;
    try { await pollOnce(); }
    catch (err) { log(`Poll error: ${err.message}`); }
    finally { running = false; }
  };

  await tick();
  setInterval(tick, POLL_INTERVAL_MS);
}

main();
