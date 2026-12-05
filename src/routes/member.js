'use strict';
// Public member page — no login. The unguessable :token is the capability.
const express = require('express');
const router = express.Router();
const m = require('../models');
const config = require('../config');
const { parseWishlistItem } = require('../validate');
const { sendShareRequest, sendShareReleased } = require('../mail');

const editHits = new Map();
function rateLimited(token) {
  const nowMs = Date.now();
  const arr = (editHits.get(token) || []).filter((t) => nowMs - t < 3600 * 1000);
  if (arr.length >= config.caps.editsPerHour) return true;
  arr.push(nowMs); editHits.set(token, arr);
  return false;
}
// Sweep stale tokens hourly so the map doesn't grow for the life of the process.
setInterval(() => {
  const cutoff = Date.now() - 3600 * 1000;
  for (const [token, arr] of editHits) {
    if (!arr.some((t) => t > cutoff)) editHits.delete(token);
  }
}, 3600 * 1000).unref();

function loadMember(req, res, next) {
  // Who-you're-buying-for behind a capability URL: never cache it, especially
  // on the shared family devices these links get opened on.
  res.set('Cache-Control', 'no-store');
  const member = m.getMemberByToken(req.params.token);
  if (!member) return res.status(404).render('member/notfound', { title: 'Not found' });
  req.member = member;
  req.event = m.getEvent(member.event_id);
  next();
}

function renderMember(req, res, extra) {
  const ev = req.event;
  const drawn = ev.status === 'drawn';
  let recipient = null; let recipientWishlist = [];
  if (drawn && req.member.assigned_to_member_id) {
    recipient = m.getMember(req.member.assigned_to_member_id);
    if (recipient) recipientWishlist = m.listWishlist(recipient.id);
  }

  // ── Shared lists ──
  const me = req.member;
  // My own share choice + who I could pick (everyone else in the event).
  const shareOptions = m.listMembers(ev.id).filter((x) => x.id !== me.id);
  const myHelper = me.share_with_member_id ? shareOptions.find((x) => x.id === me.share_with_member_id) || null : null;
  // As a Santa: has the person I buy for shared their list with someone (other than me)?
  let santaShare = null;
  if (recipient && recipient.share_with_member_id && recipient.share_with_member_id !== me.id) {
    const helper = m.getMember(recipient.share_with_member_id);
    if (helper) santaShare = { helper, released: Boolean(recipient.share_released_at), pickId: recipient.santa_pick_item_id };
  }
  // As a helper: lists shared with me. Skip the one I'm the Santa for — I already see it in full.
  const sharedWithMe = m.listSharedWith(me.id)
    .filter((o) => o.id !== me.id && o.id !== me.assigned_to_member_id)
    .map((o) => ({
      owner: o,
      released: drawn && Boolean(o.share_released_at),
      items: drawn && o.share_released_at ? m.listWishlist(o.id).filter((it) => it.id !== o.santa_pick_item_id) : [],
    }));

  res.render('member/page', Object.assign({
    title: ev.name, event: ev, member: req.member, drawn,
    closed: ev.status === 'closed',
    recipient, recipientWishlist,
    shareOptions, myHelper, santaShare, sharedWithMe,
    revealed: Boolean(req.member.revealed_at),
    myWishlist: m.listWishlist(req.member.id),
    error: null,
  }, extra || {}));
}

router.get('/:token', loadMember, (req, res) => {
  m.markOpened(req.member.id);
  renderMember(req, res);
});

// Mark the first-time reveal as done (fired by the unwrap interaction).
router.post('/:token/reveal', loadMember, (req, res) => {
  m.markRevealed(req.member.id);
  res.redirect(`/m/${req.params.token}`);
});

// ─── Own wishlist ────────────────────────────────────────────
router.post('/:token/wishlist', loadMember, (req, res) => {
  if (rateLimited(req.params.token)) return renderMember(req, res, { error: 'Too many changes just now — please slow down.' });
  if (m.countWishlist(req.member.id) >= config.caps.wishlistItemsPerMember) return renderMember(req, res, { error: 'Wishlist is full.' });
  const { errors, data } = parseWishlistItem(req.body);
  if (errors.length) return renderMember(req, res, { error: errors.join(' ') });
  m.addWishlistItem(req.member.id, data);
  res.redirect(`/m/${req.params.token}#mywishlist`);
});
router.post('/:token/wishlist/:iid/edit', loadMember, (req, res) => {
  const item = m.getWishlistItem(parseInt(req.params.iid, 10));
  if (!item || item.member_id !== req.member.id) return res.redirect(`/m/${req.params.token}`);
  const { errors, data } = parseWishlistItem(req.body);
  if (errors.length) return renderMember(req, res, { error: errors.join(' ') });
  m.updateWishlistItem(item.id, data);
  res.redirect(`/m/${req.params.token}#mywishlist`);
});
router.post('/:token/wishlist/:iid/delete', loadMember, (req, res) => {
  const item = m.getWishlistItem(parseInt(req.params.iid, 10));
  if (item && item.member_id === req.member.id) m.deleteWishlistItem(item.id);
  res.redirect(`/m/${req.params.token}#mywishlist`);
});

// ─── Shared lists ────────────────────────────────────────────
// Owner: share my list with another member of the event (or stop sharing).
router.post('/:token/share', loadMember, async (req, res) => {
  if (req.event.status === 'closed') return res.redirect(`/m/${req.params.token}`);
  if (rateLimited(req.params.token)) return renderMember(req, res, { error: 'Too many changes just now — please slow down.' });
  const raw = String(req.body.helper_id || '');
  let helper = null;
  if (raw) {
    helper = m.getMember(parseInt(raw, 10));
    if (!helper || helper.event_id !== req.member.event_id || helper.id === req.member.id) {
      return renderMember(req, res, { error: 'Pick someone from this Secret Santa to share with.' });
    }
  }
  const newId = helper ? helper.id : null;
  if (newId === req.member.share_with_member_id) return res.redirect(`/m/${req.params.token}#share`);
  m.setShare(req.member.id, newId);

  // Tell the Santa (if drawn, and unless the helper IS the Santa — they already see the list).
  if (helper && req.event.status === 'drawn') {
    const santa = m.santaOf(req.member.id);
    if (santa && santa.id !== helper.id) await sendShareRequest(req.event, santa, req.member.name, helper.name);
  }
  res.redirect(`/m/${req.params.token}#share`);
});

// Santa: record what I'm buying and release the rest of my recipient's list to their helper.
// Re-posting changes the pick; the helper is only emailed the first time.
router.post('/:token/share/release', loadMember, async (req, res) => {
  const back = `/m/${req.params.token}#theirlist`;
  if (req.event.status !== 'drawn' || !req.member.assigned_to_member_id) return res.redirect(back);
  const owner = m.getMember(req.member.assigned_to_member_id);
  if (!owner || !owner.share_with_member_id || owner.share_with_member_id === req.member.id) return res.redirect(back);
  const helper = m.getMember(owner.share_with_member_id);
  if (!helper) return res.redirect(back);

  let pickId = null;
  const raw = String(req.body.pick || '');
  if (raw !== 'none') {
    const item = m.getWishlistItem(parseInt(raw, 10));
    if (!item || item.member_id !== owner.id) {
      return renderMember(req, res, { error: 'Choose the gift you\'re getting (or "something not on the list").' });
    }
    pickId = item.id;
  }
  const firstRelease = !owner.share_released_at;
  m.releaseShare(owner.id, pickId);
  if (firstRelease) await sendShareReleased(req.event, helper, owner.name);
  res.redirect(back);
});

module.exports = router;
