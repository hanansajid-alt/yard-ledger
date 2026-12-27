// Forgot admin password: email a 6-digit code to the recovery email, then
// set a new admin password with that code. Admin only — the admin can then
// change the salesman password from Settings.
import crypto from 'node:crypto';
import {
  route, HttpError, getSettings, setSetting, deleteSetting, setPassword, signOutEveryone, setSession,
  roleForPassword, checkNewPassword, maskEmail, sendEmail, codeHash, totpRec, checkTotp,
} from './_lib.js';

const slow = () => new Promise(r => setTimeout(r, 700));
const TTL = 10 * 60000, GAP = 60000, MAX_TRIES = 5;

export default route({
  POST: async (req, res, body) => {
    const s = await getSettings(true);
    const email = s.recovery_email;
    if (!email) throw new HttpError(400, 'No recovery email is set. Use the Vercel ADMIN_PASSWORD method in the access guide.');

    if (body.action === 'send') {
      const prev = s.pw_reset;
      if (prev && Date.now() - prev.sentAt < GAP) throw new HttpError(429, 'A code was just sent. Wait a minute before asking for another.');
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      await sendEmail(email, `Mian ledger: your code is ${code}`,
        `Your code to reset the Mian ledger admin password is: ${code}\n\nIt works for 10 minutes. If you did not ask for this, ignore this email — your password stays the same.`);
      await setSetting('pw_reset', { hash: codeHash(code), sentAt: Date.now(), tries: 0 }, `Password-reset code emailed to ${maskEmail(email)}`);
      return { sent: true, to: maskEmail(email), needsTotp: !!totpRec(s) };
    }

    if (body.action === 'reset') {
      const r = s.pw_reset;
      if (!r || Date.now() - r.sentAt > TTL) throw new HttpError(400, 'The code has expired. Ask for a new one.');
      if (r.tries >= MAX_TRIES) { await deleteSetting('pw_reset'); throw new HttpError(400, 'Too many wrong codes. Ask for a new one.'); }
      const code = String(body.code || '').replace(/\D/g, '');
      const ok = code.length === 6 && crypto.timingSafeEqual(Buffer.from(codeHash(code)), Buffer.from(r.hash));
      if (!ok) { await setSetting('pw_reset', { ...r, tries: r.tries + 1 }); await slow(); throw new HttpError(400, 'That code is not right'); }
      const t = totpRec(s);
      if (t) {
        const step = checkTotp(t.secret, body.totp, t.lastStep ?? -1);
        if (step < 0) { await slow(); throw new HttpError(400, 'Also enter the 6-digit code from your authenticator app'); }
        await setSetting('totp', { ...t, lastStep: step });
      }
      const pw = checkNewPassword(body.newPassword);
      if ((await roleForPassword(pw)) === 'salesman') throw new HttpError(400, 'Admin and salesman passwords must be different');
      await setPassword('admin', pw, 'Admin password reset with an emailed code');
      await deleteSetting('pw_reset');
      await signOutEveryone();
      await setSession(req, res, 'admin');
      return { ok: true, role: 'admin' };
    }
    throw new HttpError(400, 'Unknown action');
  },
}, { auth: false });
