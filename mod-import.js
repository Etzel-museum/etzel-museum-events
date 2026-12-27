// Manual import from the official museums site. That site refuses requests from
// GitHub's servers (403 since December 2026), so the admin brings the list over
// themselves: open it, view source, copy, paste here. Ids match
// scripts/scrape-events.js, so the automatic job can take over again later
// without creating duplicates.
import {
  collection, doc, getDoc, getDocs, writeBatch, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.13.0/firebase-firestore.js";

const SITE_BASE = 'https://museums.mod.gov.il';
const DEFAULT_CAPACITY = 50;

function hashString(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

function parseUpcoming(raw, museumName) {
  let items;
  try {
    // The list is one long line; any line breaks come from copying it.
    items = JSON.parse(raw.replace(/[\r\n]+/g, '').trim());
    if (typeof items === 'string') items = JSON.parse(items);
  } catch (e) {
    items = null;
  }
  if (!Array.isArray(items)) {
    throw new Error('הטקסט שהודבק לא תקין. ודאו שהעתקתם מתצוגת המקור (Ctrl+U), ושהעתקתם את הכל (Ctrl+A).');
  }

  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
  const groups = new Map();
  for (const it of items) {
    const title = (it.LinkTitle || '').trim();
    const start = (it.MuseumEventStartDate || '').slice(0, 10);
    const end = (it.MuseumEventEndDate || '').slice(0, 10) || start;
    if ((it.MuseumEventName || '').trim() !== museumName || !title || end < today) continue;

    if (!groups.has(title)) groups.set(title, { title, summary: '', imageSrc: '', dates: [], sessions: [] });
    const group = groups.get(title);
    group.summary = group.summary || (it.MuseumEventInfo || '').trim();
    const image = it.MuseumEventImg_Url || '';
    if (image && !group.imageSrc) group.imageSrc = new URL(image, SITE_BASE).href;

    const hour = (it.MuseumEventStartHour || '').trim();
    group.dates.push({ start, end, hour });
    if (start < today) continue;
    for (const time of hour.match(/\d{1,2}:\d{2}/g) || []) {
      const dateTime = `${start}T${time}`;
      if (!group.sessions.some(s => s.dateTime === dateTime)) group.sessions.push({ date: start, time, dateTime });
    }
  }
  return [...groups.values()];
}

const showDate = iso => iso.split('-').reverse().join('/');

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function setupModImport({ db, museumName, uploadImage, onImported }) {
  const pasteBox = document.getElementById('modPaste');
  const msg = document.getElementById('modImportMsg');
  const preview = document.getElementById('modImportPreview');

  function show(text, kind) {
    msg.textContent = text;
    msg.className = `msg ${kind}`;
  }

  // Compare against what's already in Firestore, so nothing is imported twice.
  async function withExisting(group) {
    const eventRef = doc(db, 'events', 'mod-' + hashString(group.title));
    const snap = await getDoc(eventRef);
    if (!snap.exists()) return { ...group, eventRef, exists: false, newSessions: group.sessions };
    const have = (await getDocs(collection(eventRef, 'sessions'))).docs.map(d => d.data().dateTime);
    return {
      ...group, eventRef, exists: true, visible: snap.data().active !== false,
      newSessions: group.sessions.filter(s => !have.includes(s.dateTime))
    };
  }

  function renderRow(event) {
    const row = el('label', '', 'session-item');
    row.style.display = 'flex';
    row.style.gap = '10px';
    row.style.color = 'var(--text)';

    const box = el('input');
    box.type = 'checkbox';
    box.checked = !event.exists;
    box.disabled = event.exists && event.newSessions.length === 0;
    row.appendChild(box);

    const body = el('div');
    body.appendChild(el('strong', event.title));
    for (const d of event.dates) {
      const range = d.end > d.start ? `${showDate(d.start)} עד ${showDate(d.end)}` : showDate(d.start);
      body.appendChild(el('div', `${range} · שעה באתר: ${d.hour || 'לא רשומה'}`));
    }
    if (event.summary) body.appendChild(el('div', event.summary, 'muted'));

    let status;
    if (event.exists) {
      status = event.newSessions.length === 0
        ? 'כבר במערכת'
        : `כבר במערכת - ${event.newSessions.length === 1 ? 'יתווסף סבב אחד' : `יתווספו ${event.newSessions.length} סבבים`}${event.visible ? ' (האירוע מוצג, הם יופיעו מיד)' : ''}`;
    } else if (event.sessions.length === 0) {
      status = 'ייווצר בלי סבבים - צריך להוסיף ידנית';
    } else {
      status = `${event.sessions.length === 1 ? 'ייווצר סבב אחד' : `ייווצרו ${event.sessions.length} סבבים`}${event.dates.some(d => d.end > d.start) ? ' (ליום הראשון בלבד)' : ''}`;
    }
    body.appendChild(el('span', status, 'badge'));
    row.appendChild(body);
    return { row, box };
  }

  async function importEvent(event) {
    const batch = writeBatch(db);
    if (!event.exists) {
      const data = {
        title: event.title,
        description: event.summary,
        source: 'mod-import',
        active: false,
        createdAt: serverTimestamp()
      };
      // Cloudinary fetches the picture itself; if the official site refuses it
      // too, link to the original instead.
      if (event.imageSrc) data.imageUrl = await uploadImage(event.imageSrc).catch(() => event.imageSrc);
      batch.set(event.eventRef, data);
    }
    for (const s of event.newSessions) {
      batch.set(doc(event.eventRef, 'sessions', hashString(s.dateTime)),
        { ...s, capacity: DEFAULT_CAPACITY, registeredCount: 0 });
    }
    await batch.commit();
  }

  async function load(raw) {
    preview.replaceChildren();
    msg.className = 'msg hidden';
    try {
      const groups = parseUpcoming(raw, museumName);
      if (groups.length === 0) {
        show(`ברשימה אין כרגע אירועים עתידיים של ${museumName}.`, 'success');
        return;
      }
      const events = await Promise.all(groups.map(withExisting));
      const rows = events.map(event => ({ event, ...renderRow(event) }));
      rows.forEach(r => preview.appendChild(r.row));

      const actions = el('div', '', 'actions');
      const button = el('button', 'ייבא את המסומנים', 'btn-primary');
      button.type = 'button';
      actions.appendChild(button);
      preview.appendChild(actions);

      button.addEventListener('click', async () => {
        const chosen = rows.filter(r => r.box.checked && !r.box.disabled).map(r => r.event);
        if (chosen.length === 0) { show('לא סומנו אירועים.', 'error'); return; }
        button.disabled = true;
        button.textContent = 'מייבא...';
        try {
          for (const event of chosen) await importEvent(event);
          preview.replaceChildren();
          show(`${chosen.length === 1 ? 'יובא אירוע אחד' : `יובאו ${chosen.length} אירועים`}. אירוע חדש נוצר מוסתר: בדקו אותו ברשימה למטה ולחצו "הצג אירוע".`, 'success');
          onImported();
        } catch (e) {
          show('הייבוא נכשל: ' + e.message, 'error');
          button.disabled = false;
          button.textContent = 'ייבא את המסומנים';
        }
      });
    } catch (e) {
      show(e.message, 'error');
    }
  }

  // The list is over a megabyte, so read the clipboard directly instead of
  // letting it land in the box.
  pasteBox.addEventListener('paste', e => {
    e.preventDefault();
    load(e.clipboardData.getData('text'));
  });
}
