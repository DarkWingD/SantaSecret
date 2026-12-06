'use strict';
// Daily wishlist digest: tells each Santa that the person they are buying for has added gift
// ideas (or that someone else suggested ideas for them) since the last email, in ONE email per Santa per day however many items were added.
//
//   node src/wishlist-digest.js              send
//   node src/wishlist-digest.js --dry-run    print who WOULD be emailed (count only), send nothing
//   node src/wishlist-digest.js --baseline   mark everything so far as already told; send nothing
//
// Privacy: who buys for whom is read here, inside the server, and goes only to the Santa
// concerned. Nothing printed or logged names the recipient, so the logs cannot be used to
// work out the draw. The email names the person to its Santa, who already knows.
const { db } = require('./db');
const { nowLocalDateStr } = require('./time');
const { sendWishlistDigest } = require('./mail');

// Items added in the last couple of hours wait for tomorrow, so someone still adding ideas
// at the time the job runs does not get split across two emails on consecutive days.
const QUIET_MS = 2 * 3600 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pending() {
  const today = nowLocalDateStr();
  const cutoff = new Date(Date.now() - QUIET_MS).toISOString();
  const events = db.prepare(
    "SELECT * FROM events WHERE status = 'drawn' AND (exchange_date IS NULL OR exchange_date = '' OR exchange_date >= ?)"
  ).all(today);
  const out = [];
  for (const ev of events) {
    const santas = db.prepare(
      'SELECT * FROM members WHERE event_id = ? AND assigned_to_member_id IS NOT NULL'
    ).all(ev.id);
    for (const santa of santas) {
      // Only items added after the draw (the draw email already pointed them at the list) and
      // after the last digest. A redraw moves drawn_at forward, which resets this by itself.
      const lower = [santa.wish_digest_at || '', ev.drawn_at || ''].sort().pop();
      const items = db.prepare(
        'SELECT name FROM wishlist_items WHERE member_id = ? AND created_at > ? AND created_at <= ? ORDER BY created_at, id'
      ).all(santa.assigned_to_member_id, lower, cutoff).map((r) => r.name);
      // Ideas other people suggested for the recipient (not ones the Santa suggested themselves).
      const suggestions = db.prepare(`
        SELECT s.name, b.name AS by_name FROM suggestions s JOIN members b ON b.id = s.by_member_id
        WHERE s.about_member_id = ? AND s.by_member_id != ? AND s.created_at > ? AND s.created_at <= ?
        ORDER BY s.created_at, s.id`).all(santa.assigned_to_member_id, santa.id, lower, cutoff);
      const recipient = db.prepare('SELECT name FROM members WHERE id = ?').get(santa.assigned_to_member_id);
      if ((items.length || suggestions.length) && recipient) {
        out.push({ ev, santa, recipientName: recipient.name, items, suggestions, cutoff });
      }
    }
  }
  return out;
}

async function run({ dryRun = false, baseline = false } = {}) {
  if (baseline) {
    const iso = new Date().toISOString();
    const n = db.prepare("UPDATE members SET wish_digest_at = ? WHERE assigned_to_member_id IS NOT NULL").run(iso).changes;
    console.log(`[digest] baseline set for ${n} member(s); nothing sent`);
    return;
  }
  const todo = pending();
  if (dryRun) {
    console.log(`[digest] dry run: ${todo.length} Santa(s) would be emailed`);
    for (const t of todo) console.log(`  event "${t.ev.name}": ${t.santa.name} <${t.santa.email}> — ${t.items.length} new item(s), ${t.suggestions.length} suggestion(s)`);
    return;
  }
  let sent = 0;
  for (const t of todo) {
    const r = await sendWishlistDigest(t.ev, t.santa, t.recipientName, t.items, t.suggestions);
    if (r.ok) {
      db.prepare('UPDATE members SET wish_digest_at = ? WHERE id = ?').run(t.cutoff, t.santa.id);
      sent += 1;
    } else if (r.limit || r.blocked || r.disabled) {
      console.log('[digest] email unavailable; stopping, will retry tomorrow');
      break;
    }
    await sleep(550);
  }
  console.log(`[digest] emailed ${sent} of ${todo.length} Santa(s)`);
}

if (require.main === module) {
  const args = process.argv.slice(2);
  run({ dryRun: args.includes('--dry-run'), baseline: args.includes('--baseline') })
    .then(() => process.exit(0))
    .catch((e) => { console.error('[digest] failed:', e && e.message); process.exit(1); });
}

module.exports = { run, pending };
