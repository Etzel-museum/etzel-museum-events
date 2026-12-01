// Pulls the museum's official events (museums.mod.gov.il) and drafts
// matching events/sessions into our own Firestore, via the Admin SDK
// (runs only inside the GitHub Action - never in the browser).
//
// The events aren't in the page's HTML at all - the page loads them
// client-side from a plain JSON endpoint (found by inspecting the page's
// own network requests). That endpoint is what we call directly; no HTML
// parsing, no headless browser, no CSS-class fragility.
//
// Design notes:
// - Groups items by title, since the source lists the same event once per
//   date (each with its own time(s)) rather than once with multiple
//   sessions - we fold those back into one event with N sessions.
// - Create-only: once an event exists it belongs to the admin. We never
//   rewrite its title/description/image, flip it between hidden and visible,
//   or touch its sessions - we only add dates/times we haven't imported yet.
// - scrapeState/{eventId} (Admin SDK only, closed to the browser by the
//   rules) remembers what was already imported, so events and sessions the
//   admin deleted don't come back on the next run.
// - Only marks a NEW event active if title/description/image/location/at
//   least one session all parsed successfully; incomplete ones stay draft
//   (active: false) for the admin to review.
// - Also self-heals registeredCount by recounting real registrations, to
//   bound the damage window of any client-side counter tampering.
const admin = require('firebase-admin');
const fs = require('fs');

const SITE_BASE = 'https://museums.mod.gov.il';
// The per-museum views (viewName=EtzelEvents) return HTTP 500 whenever the
// view has no upcoming events, which broke this job once the last event
// passed. The unfiltered list always answers, so we pull it all and filter
// by museum name + future date ourselves.
const EVENTS_API_URL = `${SITE_BASE}/modService/ListController/GetModItems?webUrl=${encodeURIComponent(SITE_BASE)}&listName=${encodeURIComponent('אירועים')}&viewName=`;
const MUSEUM_NAME = 'מוזיאון האצ"ל';
const CLOUDINARY_CLOUD_NAME = 'qtdjlxjs';
const CLOUDINARY_UPLOAD_PRESET = 'קלודקוד';
const DEFAULT_CAPACITY = 50;

function hashString(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

function parseTimes(timeStr) {
  return (timeStr || '').match(/\d{1,2}:\d{2}/g) || [];
}

async function uploadImageToCloudinary(imageUrl) {
  const imgRes = await fetch(imageUrl);
  if (!imgRes.ok) throw new Error(`image fetch failed (${imgRes.status}): ${imageUrl}`);
  const blob = await imgRes.blob();
  const form = new FormData();
  form.append('file', blob, 'event.jpg');
  form.append('upload_preset', CLOUDINARY_UPLOAD_PRESET);
  const res = await fetch(`https://api.cloudinary.com/v1_1/${CLOUDINARY_CLOUD_NAME}/image/upload`, {
    method: 'POST',
    body: form
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`cloudinary upload failed: ${JSON.stringify(data)}`);
  return data.secure_url;
}

async function fetchCards() {
  const res = await fetch(EVENTS_API_URL);
  if (!res.ok) throw new Error(`events API fetch failed: ${res.status}`);
  const outer = await res.json();
  const items = typeof outer === 'string' ? JSON.parse(outer) : outer;

  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
  const upcoming = items.filter(it =>
    (it.MuseumEventName || '').trim() === MUSEUM_NAME &&
    (it.MuseumEventStartDate || '').slice(0, 10) >= today
  );

  return upcoming.map(it => {
    const title = (it.LinkTitle || '').trim();
    const summary = (it.MuseumEventInfo || '').trim();
    const location = (it.MuseumEventLocation || '').trim();
    let imageSrc = it.MuseumEventImg_Url || '';
    if (imageSrc && !/^https?:\/\//.test(imageSrc)) imageSrc = new URL(imageSrc, SITE_BASE).href;
    const dateStr = (it.MuseumEventStartDate || '').slice(0, 10); // already YYYY-MM-DD
    const timeStr = it.MuseumEventStartHour || '';
    return { title, summary, imageSrc, dateStr, timeStr, location };
  }).filter(c => c.title);
}

async function main() {
  admin.initializeApp({
    credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT))
  });
  const db = admin.firestore();

  const cards = await fetchCards();

  const groups = new Map();
  for (const card of cards) {
    if (!groups.has(card.title)) groups.set(card.title, []);
    groups.get(card.title).push(card);
  }

  let created = 0, existing = 0, deleted = 0, draft = 0, sessionsWritten = 0;

  for (const [title, group] of groups) {
    const summary = group[0].summary;
    const location = group.map(c => c.location).find(Boolean) || '';
    const imageSrc = group.map(c => c.imageSrc).find(Boolean) || '';

    const sessions = [];
    for (const card of group) {
      const date = /^\d{4}-\d{2}-\d{2}$/.test(card.dateStr) ? card.dateStr : null;
      const times = parseTimes(card.timeStr);
      if (!date || times.length === 0) continue;
      for (const time of times) sessions.push({ date, time, dateTime: `${date}T${time}` });
    }

    const eventId = 'mod-' + hashString(title);
    const eventRef = db.collection('events').doc(eventId);
    const stateRef = db.collection('scrapeState').doc(eventId);
    const eventSnap = await eventRef.get();
    const stateSnap = await stateRef.get();

    // Imported before and gone now means the admin deleted it.
    if (!eventSnap.exists && stateSnap.exists) {
      deleted++;
      continue;
    }

    // One batch, so an event is never left behind without its state.
    const batch = db.batch();
    let imported = stateSnap.exists ? stateSnap.data().sessionIds : [];

    if (eventSnap.exists) {
      existing++;
      // Events imported before scrapeState existed: whatever the source lists
      // today counts as already imported.
      if (!stateSnap.exists) imported = sessions.map(s => hashString(s.dateTime));
    } else {
      const fieldsOk = !!(title && summary && imageSrc && location && sessions.length > 0);
      const eventData = {
        title,
        description: summary,
        source: 'mod-scrape',
        active: fieldsOk,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      };
      if (imageSrc) {
        try {
          eventData.imageUrl = await uploadImageToCloudinary(imageSrc);
        } catch (e) {
          console.error(`image upload failed for "${title}":`, e.message);
        }
      }
      batch.set(eventRef, eventData);
      created++;
      if (!fieldsOk) draft++;
    }

    for (const s of sessions) {
      const sessionId = hashString(s.dateTime);
      if (imported.includes(sessionId)) continue;
      imported.push(sessionId);
      const sessionRef = eventRef.collection('sessions').doc(sessionId);
      if ((await sessionRef.get()).exists) continue;
      batch.set(sessionRef, { date: s.date, time: s.time, dateTime: s.dateTime, capacity: DEFAULT_CAPACITY, registeredCount: 0 });
      sessionsWritten++;
    }

    batch.set(stateRef, { title, sessionIds: imported });
    await batch.commit();
  }

  // Integrity self-heal: recompute registeredCount from real registrations,
  // bounding how long any tampered counter can stay wrong.
  let healed = 0;
  const eventsSnap = await db.collection('events').get();
  for (const eventDoc of eventsSnap.docs) {
    const sessionsSnap = await eventDoc.ref.collection('sessions').get();
    for (const sessionDoc of sessionsSnap.docs) {
      const regsSnap = await sessionDoc.ref.collection('registrations').get();
      const real = regsSnap.docs.reduce((sum, r) => sum + (r.data().partySize || 0), 0);
      if (real !== (sessionDoc.data().registeredCount || 0)) {
        await sessionDoc.ref.update({ registeredCount: real });
        healed++;
      }
    }
  }

  const summaryText = `Scraped ${cards.length} cards -> ${groups.size} events (${created} new, ${existing} existing, ${deleted} deleted by admin, ${draft} left as draft), ${sessionsWritten} new sessions, ${healed} counters healed.`;
  console.log(summaryText);
  fs.writeFileSync('last-scrape.json', JSON.stringify({ ranAt: new Date().toISOString(), summary: summaryText }, null, 2));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
