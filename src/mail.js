'use strict';
// Transactional email via Resend. Blank RESEND_API_KEY disables email (logs instead).
const { mail, baseUrl, adminEmail } = require('./config');
const { formatDate } = require('./time');
const { emailBlocked, blockEmailThisMonth } = require('./db');

let resend = null;
if (mail.enabled) { const { Resend } = require('resend'); resend = new Resend(mail.resendKey); }

function isMonthlyLimit(err) {
  if (!err) return false;
  const code = err.statusCode || err.status || 0;
  const s = `${err.name || ''} ${err.message || ''}`.toLowerCase();
  if (/rate/.test(s)) return false;
  return code === 402 || /limit|quota|exceeded|maximum reached|reached your/.test(s);
}

async function send({ to, subject, html, text }) {
  if (!resend) { console.log(`[mail:disabled] to=${to} subject="${subject}"`); return { ok: false, disabled: true }; }
  if (emailBlocked()) return { ok: false, blocked: true };
  try {
    const res = await resend.emails.send({ from: mail.from, to, subject, html, text });
    if (res && res.error) {
      const limit = isMonthlyLimit(res.error);
      if (limit) blockEmailThisMonth();
      console.error('[mail:error]', res.error.message || res.error);
      return { ok: false, error: res.error.message || 'send failed', limit };
    }
    return { ok: true, id: res && res.data ? res.data.id : null };
  } catch (err) {
    const limit = isMonthlyLimit(err);
    if (limit) blockEmailThisMonth();
    console.error('[mail:error]', (err && err.message) || err);
    return { ok: false, error: (err && err.message) || 'send failed', limit };
  }
}

function esc(s) { return String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

function eventLines(event) {
  const bits = [];
  if (event.exchange_date) bits.push(`📅 ${esc(formatDate(event.exchange_date))}`);
  if (event.location) bits.push(`📍 ${esc(event.location)}`);
  if (event.budget) bits.push(`💰 ${esc(event.budget)}`);
  return bits.length ? `<p style="color:#556">${bits.join(' &nbsp;·&nbsp; ')}</p>` : '';
}

// Admin gets pinged on a new access request.
async function notifyAdminNewRequest(org) {
  const link = `${baseUrl}/admin`;
  return send({
    to: adminEmail,
    subject: `Secret Santa: access request from ${org.email}`,
    text: `${org.email} requested to run Secret Santa events.\nReview: ${link}`,
    html: `<p><strong>${esc(org.email)}</strong> requested access to run Secret Santa events.</p><p><a href="${link}">Review in admin</a></p>`,
  });
}
async function notifyRequesterApproved(org) {
  const link = `${baseUrl}/organiser`;
  return send({
    to: org.email,
    subject: 'You can now run Secret Santa events',
    text: `You're approved. Create your first event: ${link}`,
    html: `<p>Good news — you're approved to run Secret Santa events.</p><p><a href="${link}">Open your organiser dashboard</a></p>`,
  });
}

// The big one: on draw, each member is emailed WHO THEY'RE BUYING FOR + their link.
async function sendDrawNotification(event, member, recipientName, postTo = null) {
  const link = `${baseUrl}/m/${member.token}`;
  const subject = `🎁 You're in "${event.name}" — here's who you got`;
  const text = `Hi ${member.name},\n\nThe draw for "${event.name}" is done!\n\n`
    + `YOU'RE BUYING FOR: ${recipientName}\n\n`
    + (postTo ? `${recipientName} can't make it to the exchange — please send your gift to:\n${postTo}\n\n` : '')
    + `Open your page to see their wishlist and add your own ideas: ${link}`;
  const html = `<div style="font-family:system-ui,Segoe UI,Arial,sans-serif;max-width:520px">
    <p>Hi ${esc(member.name)},</p>
    <p>The draw for <strong>${esc(event.name)}</strong> is done! 🎉</p>
    ${eventLines(event)}
    <div style="margin:18px 0;padding:18px 20px;border-radius:14px;background:#0f5132;color:#fff;text-align:center">
      <div style="font-size:13px;letter-spacing:.08em;text-transform:uppercase;opacity:.85">You're buying for</div>
      <div style="font-size:26px;font-weight:800;margin-top:4px">🎁 ${esc(recipientName)}</div>
    </div>
    ${postTo ? `<p>📦 <strong>${esc(recipientName)} can't make it to the exchange</strong> — please send your gift to:</p>
    <p style="white-space:pre-line;padding:10px 14px;border-left:3px solid #b02a2a;background:#faf6ee">${esc(postTo)}</p>` : ''}
    <p><a href="${link}" style="display:inline-block;padding:11px 18px;border-radius:10px;background:#b02a2a;color:#fff;text-decoration:none;font-weight:600">See their wishlist &amp; add yours</a></p>
    <p style="color:#889;font-size:13px">Keep it secret — this is just for you!</p>
  </div>`;
  return send({ to: member.email, subject, text, html });
}

// Organiser-triggered nudge to members with an empty wishlist.
async function sendWishlistNudge(event, member) {
  const link = `${baseUrl}/m/${member.token}`;
  const subject = `Don't forget your wishlist for "${event.name}"`;
  const text = `Hi ${member.name},\n\nAdd a few gift ideas so your Secret Santa knows what you'd like: ${link}`;
  const html = `<p>Hi ${esc(member.name)},</p><p>Add a few gift ideas for <strong>${esc(event.name)}</strong> so your Secret Santa knows what you'd like:</p>${eventLines(event)}<p><a href="${link}">Add your wishlist</a></p>`;
  return send({ to: member.email, subject, text, html });
}

// Daily digest to a Santa: the person they buy for added gift ideas, and/or other people
// suggested ideas for them. One email per day at most.
async function sendWishlistDigest(event, santa, recipientName, items, suggestions = []) {
  const link = `${baseUrl}/m/${santa.token}`;
  const n = items.length; const k = suggestions.length;
  const subject = n
    ? `🎁 ${recipientName} added ${n === 1 ? 'a gift idea' : n + ' gift ideas'} to their wishlist`
    : `💡 New gift ${k === 1 ? 'idea' : 'ideas'} for ${recipientName}`;
  const textParts = [`Hi ${santa.name},\n`];
  if (n) textParts.push(`${recipientName} has added to their wishlist for "${event.name}":\n\n` + items.map((i) => `  • ${i}`).join('\n') + '\n');
  if (k) textParts.push(`Other people have suggested ideas for ${recipientName}:\n\n` + suggestions.map((sg) => `  • ${sg.name} (from ${sg.by_name})`).join('\n') + '\n');
  textParts.push(`See everything: ${link}\n\n(This is one automatic email a day, only on days something new is added.)`);
  const html = `<div style="font-family:system-ui,Segoe UI,Arial,sans-serif;max-width:520px">
    <p>Hi ${esc(santa.name)},</p>
    ${n ? `<p><strong>${esc(recipientName)}</strong> has added to their wishlist for <strong>${esc(event.name)}</strong>:</p>
    <ul>${items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>` : ''}
    ${k ? `<p>💡 Other people have suggested ideas for <strong>${esc(recipientName)}</strong>:</p>
    <ul>${suggestions.map((sg) => `<li>${esc(sg.name)} <span style="color:#778">— from ${esc(sg.by_name)}</span></li>`).join('')}</ul>` : ''}
    <p><a href="${link}" style="display:inline-block;padding:11px 18px;border-radius:10px;background:#b02a2a;color:#fff;text-decoration:none;font-weight:600">See everything</a></p>
    <p style="color:#889;font-size:13px">One automatic email a day, only on days something new is added. Keep it secret!</p>
  </div>`;
  return send({ to: santa.email, subject, text: textParts.join('\n'), html });
}

// To a Santa: the person they buy for has shared their list with a helper (e.g. a partner).
// The helper can't see it until the Santa picks their gift and releases the rest.
async function sendShareRequest(event, santa, ownerName, helperName) {
  const link = `${baseUrl}/m/${santa.token}`;
  const subject = `🤝 ${ownerName} wants to share their wishlist with ${helperName}`;
  const text = `Hi ${santa.name},\n\n${ownerName} has shared their wishlist for "${event.name}" with ${helperName}, `
    + `who is also getting them a gift.\n\n${helperName} can't see it until you've chosen what you're buying. `
    + `Pick your gift, then release the rest of the list so ${helperName} doesn't double up: ${link}\n\n`
    + `${helperName} won't be told who you are.`;
  const html = `<div style="font-family:system-ui,Segoe UI,Arial,sans-serif;max-width:520px">
    <p>Hi ${esc(santa.name)},</p>
    <p><strong>${esc(ownerName)}</strong> has shared their wishlist for <strong>${esc(event.name)}</strong> with
      <strong>${esc(helperName)}</strong>, who is also getting them a gift.</p>
    <p>${esc(helperName)} can't see the list until you've chosen what you're buying. Pick your gift, then release
      the rest so they don't double up.</p>
    <p><a href="${link}" style="display:inline-block;padding:11px 18px;border-radius:10px;background:#b02a2a;color:#fff;text-decoration:none;font-weight:600">Pick &amp; release</a></p>
    <p style="color:#889;font-size:13px">${esc(helperName)} won't be told who you are.</p>
  </div>`;
  return send({ to: santa.email, subject, text, html });
}

// To the helper: the owner's Santa has picked and released the rest of the list.
async function sendShareReleased(event, helper, ownerName) {
  const link = `${baseUrl}/m/${helper.token}#shared`;
  const subject = `🎁 ${ownerName}'s wishlist is ready for you`;
  const text = `Hi ${helper.name},\n\n${ownerName} shared their wishlist for "${event.name}" with you, and their `
    + `Secret Santa has now chosen their gift. The rest of the list is yours to pick from: ${link}`;
  const html = `<div style="font-family:system-ui,Segoe UI,Arial,sans-serif;max-width:520px">
    <p>Hi ${esc(helper.name)},</p>
    <p><strong>${esc(ownerName)}</strong> shared their wishlist for <strong>${esc(event.name)}</strong> with you,
      and their Secret Santa has now chosen their gift. The rest of the list is yours to pick from.</p>
    <p><a href="${link}" style="display:inline-block;padding:11px 18px;border-radius:10px;background:#b02a2a;color:#fff;text-decoration:none;font-weight:600">See ${esc(ownerName)}'s list</a></p>
  </div>`;
  return send({ to: helper.email, subject, text, html });
}

// To a Santa: the person they buy for changed their attendance / address.
async function sendAttendanceUpdate(event, santa, recipientName, notAttending, address) {
  const link = `${baseUrl}/m/${santa.token}`;
  const subject = notAttending
    ? `📦 ${recipientName} can't make it — where to send your gift`
    : `🎄 ${recipientName} will be at the exchange after all`;
  const text = notAttending
    ? `Hi ${santa.name},\n\n${recipientName} can't make it to "${event.name}". Please send your gift to:\n\n${address}\n\nYour page: ${link}`
    : `Hi ${santa.name},\n\n${recipientName} will be at "${event.name}" after all, so you can bring your gift on the day.\n\nYour page: ${link}`;
  const html = notAttending
    ? `<div style="font-family:system-ui,Segoe UI,Arial,sans-serif;max-width:520px">
    <p>Hi ${esc(santa.name)},</p>
    <p><strong>${esc(recipientName)}</strong> can't make it to <strong>${esc(event.name)}</strong>. Please send your gift to:</p>
    <p style="white-space:pre-line;padding:10px 14px;border-left:3px solid #b02a2a;background:#faf6ee">${esc(address)}</p>
    <p><a href="${link}">Open your Secret Santa page</a></p>
    <p style="color:#889;font-size:13px">Keep it secret — only you have this address.</p></div>`
    : `<div style="font-family:system-ui,Segoe UI,Arial,sans-serif;max-width:520px">
    <p>Hi ${esc(santa.name)},</p>
    <p><strong>${esc(recipientName)}</strong> will be at <strong>${esc(event.name)}</strong> after all, so you can bring your gift on the day.</p>
    <p><a href="${link}">Open your Secret Santa page</a></p></div>`;
  return send({ to: santa.email, subject, text, html });
}

module.exports = { sendAttendanceUpdate, send, sendShareRequest, sendShareReleased, notifyAdminNewRequest, notifyRequesterApproved, sendDrawNotification, sendWishlistNudge, sendWishlistDigest };
