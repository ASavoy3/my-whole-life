/* Our planner: phone notifications.
   Runs on GitHub Actions every ~10 minutes (see .github/workflows/notify.yml).
   Needs one repository secret, FIREBASE_SA: the Firebase service account key (JSON).
   It reads each shared planner, decides what is due, and sends Web Push messages to the
   phones that turned notifications on. The push signing keys are made on the first run and kept
   in a Firestore document the app itself can't read (secrets/vapid); only the public half is
   copied into each planner (spaces/{id}/meta/push) so phones can subscribe. */
import * as webpush from 'web-push';

export const APP = 'https://asavoy3.github.io/my-whole-life/';
const PSEED = [{ id: 'dog', name: 'Jojo', kind: 'dog' }, { id: 'cat', name: 'Beaux', kind: 'cat' }];
const PTASK = { dog: ['am', 'pm', 'out', 'water'], cat: ['am', 'pm', 'water', 'litter'], other: ['am', 'pm', 'water'] };

/* ---- dates in the phone's own time zone ---- */
export function local(tz, when = Date.now()) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const o = Object.fromEntries(f.formatToParts(new Date(when)).map(p => [p.type, p.value]));
  return { dk: `${o.year}-${o.month}-${o.day}`, mins: +o.hour * 60 + +o.minute };
}
const pd = k => { const [y, m, d] = k.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const dk = d => d.toISOString().slice(0, 10);
const addD = (d, n) => new Date(d.getTime() + n * 864e5);
const mins = t => { const [h, m] = String(t).split(':').map(Number); return h * 60 + (m || 0); };
export const fmtT = t => { let [h, m] = String(t).split(':').map(Number); const ap = h >= 12 ? 'pm' : 'am'; h = h % 12 || 12; return m ? `${h}:${String(m).padStart(2, '0')} ${ap}` : `${h} ${ap}`; };
const money = n => '$' + (+n || 0).toLocaleString('en-US', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 });
const cap = s => s ? s[0].toUpperCase() + s.slice(1) : s;
const names = a => a.length < 3 ? a.join(' and ') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1];

/* same repeat rules as the app (paydays, subscriptions) */
export function repeats(freq, anchor, a, b, d1, d2) {
  const out = []; if (!anchor && freq !== 'semi') return out;
  const clamp = (y, m, d) => new Date(Date.UTC(y, m, Math.min(d, new Date(Date.UTC(y, m + 1, 0)).getUTCDate())));
  const A0 = anchor ? pd(anchor) : null; if (A0) a = new Date(Math.max(a, A0));
  if (freq === 'weekly' || freq === 'biweekly') { const st = freq === 'weekly' ? 7 : 14, A = pd(anchor); let n = Math.ceil(Math.round((a - A) / 864e5) / st), x = addD(A, n * st); while (x <= b) { if (x >= a) out.push(dk(x)); x = addD(x, st); } return out; }
  if (freq === 'semi') { for (let y = a.getUTCFullYear(), m = a.getUTCMonth(); new Date(Date.UTC(y, m, 1)) <= b; m++) [d1 || 1, d2 || 15].forEach(d => { const x = clamp(y, m, d); if (x >= a && x <= b) out.push(dk(x)); }); return out.sort(); }
  const A = pd(anchor);
  for (let y = a.getUTCFullYear(), m = a.getUTCMonth(); new Date(Date.UTC(y, m, 1)) <= b; m++) { if (freq === 'yearly' && m % 12 !== A.getUTCMonth()) continue; const x = clamp(y, m, A.getUTCDate()); if (x >= a && x <= b) out.push(dk(x)); }
  return out;
}

/* ---- what is due for one person right now ----
   S = everything read for this planner; p = 'a' | 'b'; L = local time; prefs = their switches */
/* does a plan happen on day k? (weekly, every 2 weeks, monthly, yearly; same rules as the app) */
export function occurs(x, k) {
  const R = { d: 1, w: 1, w2: 1, m: 1, y: 1 };
  if (x.de && !x.rep) return k >= x.d && k <= x.de;
  if (!x.rep || !R[x.rep]) return x.d === k;
  if (x.rep === 'd') return k >= x.d && !(x.until && k > x.until) && !(x.skip && x.skip[k]);
  if (k < x.d || (x.until && k > x.until) || (x.skip && x.skip[k])) return false;
  const a = pd(x.d), b = pd(k), n = Math.round((b - a) / 864e5);
  if (x.rep === 'w' || x.rep === 'w2') return n % (x.rep === 'w' ? 7 : 14) === 0;
  const last = new Date(Date.UTC(b.getUTCFullYear(), b.getUTCMonth() + 1, 0)).getUTCDate(), dayOk = b.getUTCDate() === Math.min(a.getUTCDate(), last);
  if (x.rep === 'm') return dayOk;
  return b.getUTCMonth() === a.getUTCMonth() && dayOk;
}
export function due(S, p, L, prefs, lastSeen, sinceRun = 10) {
  const out = [], other = p === 'a' ? 'b' : 'a', NM = q => (S.people[q] && S.people[q].name) || (q === 'a' ? 'You' : 'Them'), awake = L.mins >= 7 * 60 && L.mins < 22 * 60;
  const tomorrow = dk(addD(pd(L.dk), 1)), url = h => `${APP}?s=${S.sid}#${h}`;
  /* 1. plan reminders: things with a time, a little before they start */
  if (prefs.plans !== false) {
    const lead = +prefs.lead || 30, ev = [];
    S.plans.forEach(x => { if (!x.t || (x.who && x.who !== 'both' && x.who !== p)) return; const r = x.rep ? ':' : ''; if (occurs(x, L.dk)) ev.push({ ...x, at: mins(x.t), id: 'p' + x.id + (r && r + L.dk) }); else if (occurs(x, tomorrow)) ev.push({ ...x, at: mins(x.t) + 1440, id: 'p' + x.id + (r && r + tomorrow) }); });
    [[L.dk, 0], [tomorrow, 1440]].forEach(([d, off]) => { const ex = (S.days[`${p}_${d}`] || {}).extra || {}; Object.entries(ex).forEach(([id, v]) => { if (v && v.t && v.txt) ev.push({ txt: v.txt, t: v.t, e: v.e, d, at: mins(v.t) + off, id: 'x' + id, mine: true }); }); });
    const late = Math.min(90, Math.max(10, sinceRun + 10)); ev.forEach(x => { const left = x.at - L.mins; if (left <= lead && left > -late) out.push({ key: `rem:${x.d}:${x.id}`, title: x.txt, body: `${left < -1 ? 'Started ' + (-left) + ' min ago' : left <= 1 ? 'Starting now' : 'In ' + left + ' min'} \u00b7 ${fmtT(x.t)}${x.e ? '\u2013' + fmtT(x.e) : ''}${x.who === 'both' ? ' \u00b7 with ' + NM(other) : ''}`, tag: 'rem-' + x.id, url: url('plans') }); });
  }
  if (!awake) return out;
  /* 2. what the other person did since the last run */
  if (prefs.partner !== false) {
    const acts = S.acts.filter(a => a.by === other && a.at > lastSeen && a.kind !== 'note').sort((a, b) => a.at - b.at), notes = S.notes.filter(n => n.by === other && n.at > lastSeen);
    notes.forEach(n => out.push({ key: 'note:' + n.id, title: `${NM(other)} left you a note`, body: n.txt || '', tag: 'note-' + n.id, url: url('today') }));
    if (acts.length > 3) out.push({ key: 'acts:' + acts[acts.length - 1].id, title: NM(other), body: `${acts.length} new things, latest: ${acts[acts.length - 1].txt}`, tag: 'acts', url: url('today') });
    else acts.forEach(a => out.push({ key: 'act:' + a.id + ':' + a.at, title: NM(other), body: cap(a.txt), tag: 'act-' + a.id, url: url(a.kind === 'plan' ? 'plans' : 'today') }));
  }
  /* 3. pets: a nudge if something hasn't happened yet */
  if (prefs.pets !== false) {
    const pets = S.pets, lg = S.petlog, at = (h, m) => L.mins >= h * 60 + m && L.mins < h * 60 + m + 90;
    const not = t => pets.filter(x => (PTASK[x.kind] || PTASK.other).includes(t) && !(lg[`${x.id}_${t}`] && lg[`${x.id}_${t}`].by));
    const checks = [['bfast', 10, 0, 'am', n => `${names(n)} ${n.length > 1 ? "haven't" : "hasn't"} had breakfast yet`], ['water', 12, 0, 'water', n => `${names(n)} could use fresh water`], ['dinner', 19, 30, 'pm', n => `${names(n)} ${n.length > 1 ? "haven't" : "hasn't"} had dinner yet`], ['litter', 20, 30, 'litter', n => `${names(n)}\u2019s litter box hasn't been cleaned today`]];
    checks.forEach(([k, h, m, t, msg]) => { if (!at(h, m)) return; const n = not(t).map(x => x.name); if (n.length) out.push({ key: `pet:${L.dk}:${k}`, title: msg(n), body: 'Tap to check it off', tag: 'pet-' + k, url: url('pets') }); });
    [[13, 0], [18, 0]].forEach(([h, m]) => { if (!at(h, m)) return; pets.filter(x => x.kind === 'dog').forEach(x => { const outs = Object.entries(lg[`${x.id}_out`] || {}).filter(([, v]) => v && v.by).map(([k]) => +k), last = outs.length ? Math.max(...outs) : 0; if (S.now - last > 4 * 3600e3) out.push({ key: `pet:${L.dk}:out${h}:${x.id}`, title: `${x.name} hasn't been out ${last ? 'in a while' : 'yet today'}`, body: last ? 'Last time was over 4 hours ago' : 'Tap to log a trip outside', tag: 'pet-out-' + x.id, url: url('pets') }); }); });
  }
  /* 4. money: payday morning, and subscriptions the evening before they charge */
  if (prefs.money !== false) {
    const M = S.money[p] || {}, P = M.pay, today = pd(L.dk);
    if (P && L.mins >= 8 * 60 && L.mins < 11 * 60 && repeats(P.freq, P.d, today, today, P.d1, P.d2).length) out.push({ key: `pay:${L.dk}`, title: 'Payday today', body: P.amt ? `${money(P.amt)} coming in` : 'Check your Money tab', tag: 'pay', url: url('money') });
    if (L.mins >= 18 * 60 && L.mins < 21 * 60) (M.subs || []).forEach(s => { if (repeats(s.freq, s.d, addD(today, 1), addD(today, 1)).length) out.push({ key: `sub:${tomorrow}:${s.id}`, title: `${s.name} charges tomorrow`, body: money(s.amt), tag: 'sub-' + s.id, url: url('money') }); });
  }
  return out;
}

/* ---- the run ---- */
async function main() {
  if (!process.env.FIREBASE_SA) { console.log('::warning title=Notifications are off::The FIREBASE_SA secret is not set yet, so no reminders were sent. Add it under Settings > Secrets and variables > Actions.'); return; }
  const { initializeApp, cert } = await import('firebase-admin/app');
  const { getFirestore } = await import('firebase-admin/firestore');
  initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SA)) });
  const db = getFirestore();
  const vref = db.doc('secrets/vapid'); let V = (await vref.get()).data();
  if (!V || !V.publicKey) { V = webpush.generateVAPIDKeys(); await vref.set(V); console.log('Made new push keys.'); }
  webpush.setVapidDetails(APP, V.publicKey, V.privateKey);
  const now = Date.now();
  let failed = 0;
  for (const sp of await db.collection('spaces').listDocuments()) {
    try { await runSpace(db, sp, V, now); } catch (e) { failed++; console.log(`::error::Planner ${sp.id.slice(0, 4)}\u2026 failed: ${e && e.message || e}`); }
  }
  if (failed) console.log(`${failed} planner(s) had a problem this run; the others were sent.`);
}
async function runSpace(db, sp, V, now) {
    const sid = sp.id, base = sp.path;
    if (((await sp.get()).data() || {}).moved) return;
    const meta = db.doc(`${base}/meta/push`), m = (await meta.get()).data();
    if (!m || m.key !== V.publicKey) await meta.set({ key: V.publicKey }, { merge: true });
    const subs = (await db.collection(`${base}/push`).get()).docs.map(d => ({ id: d.id, ref: d.ref, ...d.data() })).filter(s => s.sub && (s.p === 'a' || s.p === 'b'));
    if (!subs.length) return;
    const stRef = db.doc(`${base}/meta/pushstate`), st = (await stRef.get()).data() || {}, sent = st.sent || {}, lastSeen = st.lastSeen || now;
    const tz = (subs.find(s => s.tz) || {}).tz || 'America/Chicago', L0 = local(tz, now), d1 = dk(addD(pd(L0.dk), 1)), d0 = dk(addD(pd(L0.dk), -1));
    const col = async c => (await db.collection(`${base}/${c}`).get()).docs.map(d => ({ id: d.id, ...d.data() }));
    const get = async p => (await db.doc(`${base}/${p}`).get()).data() || null;
    const S = { sid, now, people: ((await sp.get()).data() || {}).people || {}, plans: [...(await db.collection(`${base}/plans`).where('d', 'in', [d0, L0.dk, d1]).get()).docs, ...(await db.collection(`${base}/plans`).where('rep', 'in', ['d', 'w', 'w2', 'm', 'y']).get()).docs].filter((d, i, a) => a.findIndex(z => z.id === d.id) === i).map(d => ({ id: d.id, ...d.data() })),
      acts: (await db.collection(`${base}/acts`).where('at', '>', lastSeen).get()).docs.map(d => ({ id: d.id, ...d.data() })),
      notes: (await db.collection(`${base}/notes`).where('at', '>', lastSeen).get()).docs.map(d => ({ id: d.id, ...d.data() })),
      days: {}, money: { a: await get('money/a'), b: await get('money/b') }, petlog: (await get(`petlog/${L0.dk}`)) || {}, pets: ((await get('pets/list')) || {}).list || PSEED };
    for (const q of ['a', 'b']) for (const d of [L0.dk, d1]) S.days[`${q}_${d}`] = (await get(`days/${q}_${d}`)) || {};
    let maxAt = lastSeen; S.acts.concat(S.notes).forEach(x => { if (x.at > maxAt) maxAt = x.at; });
    for (const p of ['a', 'b']) {
      const mine = subs.filter(s => s.p === p); if (!mine.length) continue;
      const prefs = { ...(mine[0].prefs || {}), lead: mine[0].lead || 30 }, L = local(mine[0].tz || tz, now), msgs = due(S, p, L, prefs, lastSeen, st.ran ? (now - st.ran) / 60000 : 10).filter(x => !sent[`${p}|${x.key}`]);
      /* "send me a test" from the app */
      for (const s of mine) if (s.test && s.test > (s.testSent || 0)) { await push(s, { title: 'Notifications are on', body: 'This phone will get planner reminders.', tag: 'test', url: `${APP}?s=${sid}#today` }); await s.ref.set({ testSent: now }, { merge: true }); }
      for (const x of msgs) { for (const s of mine) await push(s, x); sent[`${p}|${x.key}`] = now; }
      if (msgs.length) console.log(`${sid.slice(0, 4)}\u2026 ${p}: sent ${msgs.length}`);
    }
    for (const k of Object.keys(sent)) if (now - sent[k] > 3 * 864e5) delete sent[k];
    /* overnight, hold on to new activity so it arrives in the morning */
    const awake = L0.mins >= 7 * 60 && L0.mins < 22 * 60;
    await stRef.set({ sent, lastSeen: awake ? maxAt : lastSeen, ran: now });
}
async function push(s, x) {
  try { await webpush.sendNotification(s.sub, JSON.stringify(x), { TTL: 3600, urgency: 'high', topic: (x.tag || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || undefined }); }
  catch (e) { if (e.statusCode === 404 || e.statusCode === 410) { await s.ref.delete(); console.log('Removed an expired phone subscription.'); } else console.log('Push failed:', e.statusCode || '', e.body || e.message); }
}
if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => { console.error(e); process.exit(1); });
