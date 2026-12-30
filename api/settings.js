// Admin settings. Opening them needs the admin password again (valid 10 minutes).
import {
  route, query, HttpError, needAdmin, needVerified, verifiedUntil, setVerified, clearVerified, setSession,
  isAdminPassword, roleForPassword, setPassword, turnOffSalesman, signOutEveryone, setSetting, getSettings,
  passwordInfo, lockHours, MIN_LOCK_HOURS, MAX_LOCK_HOURS,
  deleteSetting, newTotpSecret, checkTotp, totpUri, totpRec, envAdminFp,
  checkNewPassword, EMAIL_RE, maskEmail, emailReady, sendEmail,
} from './_lib.js';
import QRCode from 'qrcode';
import { geminiReady, testGemini, DEFAULT_WORDS } from './_gemini.js';
import { cleanPhone } from './_weekly.js';

const slow = () => new Promise(r => setTimeout(r, 700));
const checkNew = checkNewPassword;

async function state(req) {
  const s = await getSettings(true);
  const log = await query(`SELECT at, what FROM settings_log ORDER BY at DESC, id DESC LIMIT 20`);
  return { ...passwordInfo(s), totpOn: !!totpRec(s), recoveryEmail: s.recovery_email || '', emailReady: emailReady(),
    weeklyRecipients: (s.weekly_recipients || []).map(x => ({ name: x.name, phone: x.phone, hasKey: !!x.key })),
    weeklyLast: s.weekly_last || null,
    voiceReady: geminiReady(), voiceWords: s.voice_words ?? DEFAULT_WORDS, voiceWordsDefault: DEFAULT_WORDS, lockHours: await lockHours(), minLock: MIN_LOCK_HOURS, maxLock: MAX_LOCK_HOURS,
    verifiedUntil: await verifiedUntil(req), log: log.rows };
}

export default route({
  GET: async (req) => { await needVerified(req); return state(req); },

  POST: async (req, res, body) => {
    needAdmin(req);
    const a = body.action;

    if (a === 'verify') {
      if (!(await isAdminPassword(body.password))) { await slow(); throw new HttpError(403, 'Wrong admin password'); }
      const t = totpRec(await getSettings(true));
      if (t) {
        const step = checkTotp(t.secret, body.code, t.lastStep ?? -1);
        if (step < 0) { await slow(); throw new HttpError(403, body.code ? 'Wrong or expired code from the authenticator app' : 'Enter the 6-digit code from your authenticator app'); }
        await setSetting('totp', { ...t, lastStep: step });
      }
      req.verifiedNow = await setVerified(req, res);
      const st = await state(req); st.verifiedUntil = req.verifiedNow; return st;
    }
    if (a === 'lock') { clearVerified(req, res); return { ok: true }; }

    await needVerified(req);

    if (a === 'adminPassword') {
      const pw = checkNew(body.newPassword);
      if ((await roleForPassword(pw)) === 'salesman') throw new HttpError(400, 'Admin and salesman passwords must be different');
      await setPassword('admin', pw, 'Admin password changed');
      await signOutEveryone();
    } else if (a === 'salesmanPassword') {
      const pw = checkNew(body.newPassword);
      if (await isAdminPassword(pw)) throw new HttpError(400, 'Admin and salesman passwords must be different');
      await setPassword('salesman', pw, 'Salesman password changed');
      await signOutEveryone();
    } else if (a === 'salesmanOff') {
      await turnOffSalesman('Salesman sign-in turned off');
      await signOutEveryone();
    } else if (a === 'lockHours') {
      const h = Number(body.hours);
      if (!Number.isInteger(h) || h < MIN_LOCK_HOURS || h > MAX_LOCK_HOURS) throw new HttpError(400, `Choose a whole number of hours from ${MIN_LOCK_HOURS} to ${MAX_LOCK_HOURS}`);
      const before = await lockHours();
      if (h !== before) await setSetting('lock_hours', h, `Edit time changed from ${before} to ${h} hours (for new entries)`);
    } else if (a === 'totpStart') {
      // new secret, kept as "pending" until the admin proves the phone shows the right code
      const secret = newTotpSecret(), uri = totpUri(secret);
      await setSetting('totp_pending', { secret, at: Date.now() });
      const svg = await QRCode.toString(uri, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
      const st = await state(req); st.setup = { secret, uri, svg }; return st;
    } else if (a === 'totpConfirm') {
      const p = (await getSettings(true)).totp_pending;
      if (!p || Date.now() - p.at > 15 * 60000) throw new HttpError(400, 'Setup expired. Press "Set up authenticator app" again.');
      const step = checkTotp(p.secret, body.code);
      if (step < 0) { await slow(); throw new HttpError(400, 'That code is not right. Check the app shows "Mian Building Materials" and try the newest code.'); }
      await setSetting('totp', { secret: p.secret, envFp: envAdminFp(), lastStep: step, since: new Date().toISOString() }, 'Authenticator app turned on');
      await deleteSetting('totp_pending');
    } else if (a === 'totpOff') {
      const t = totpRec(await getSettings(true));
      if (!t) throw new HttpError(400, 'The authenticator app is not on');
      if (checkTotp(t.secret, body.code, -1) < 0) { await slow(); throw new HttpError(400, 'Wrong or expired code from the authenticator app'); }
      await deleteSetting('totp', 'Authenticator app turned off');
    } else if (a === 'recoveryEmail') {
      const email = String(body.email || '').trim().toLowerCase();
      if (!email) await deleteSetting('recovery_email', 'Recovery email removed');
      else {
        if (!EMAIL_RE.test(email) || email.length > 200) throw new HttpError(400, 'That email address does not look right');
        await setSetting('recovery_email', email, `Recovery email set to ${maskEmail(email)}`);
      }
    } else if (a === 'testEmail') {
      const email = (await getSettings(true)).recovery_email;
      if (!email) throw new HttpError(400, 'Save a recovery email first');
      await sendEmail(email, 'Mian ledger: test email', 'This is a test. Password-reset codes for the Mian ledger admin will come to this address.');
      const st = await state(req); st.testSent = maskEmail(email); return st;
    } else if (a === 'weeklyRecipients') {
      // [{name, phone, key}] — a blank key keeps the key already saved for that number
      const cur = (await getSettings(true)).weekly_recipients || [];
      const list = (Array.isArray(body.list) ? body.list : []).slice(0, 10).map(x => {
        const phone = cleanPhone(x.phone);
        if (!/^\+\d{10,15}$/.test(phone)) throw new HttpError(400, `Phone number "${String(x.phone).slice(0, 20)}" should look like +923001234567`);
        const key = String(x.key || '').trim() || cur.find(c => c.phone === phone)?.key || '';
        if (!/^[\w-]{3,40}$/.test(key)) throw new HttpError(400, `Add the CallMeBot key for ${phone}`);
        return { name: String(x.name || '').trim().slice(0, 40) || phone, phone, key };
      });
      await setSetting('weekly_recipients', list, `Weekly WhatsApp numbers: ${list.length ? list.map(x => x.name).join(', ') : 'none'}`);
    } else if (a === 'voiceWords') {
      const w = String(body.words ?? '').replace(/\r/g, '').split('\n').map(l => l.trim()).filter(Boolean).join('\n');
      if (w.length > 8000) throw new HttpError(400, 'The word list is too long');
      const bad = w.split('\n').find(l => l.split('=').length !== 2 || !l.split('=')[0].trim() || !l.split('=')[1].trim());
      if (bad) throw new HttpError(400, `Each line needs words = product name. Fix: "${bad.slice(0, 60)}"`);
      await setSetting('voice_words', w, 'Voice entry word list changed');
    } else if (a === 'voiceTest') {
      const t = await testGemini();
      const st = await state(req); st.voiceTest = t; return st;
    } else if (a === 'signOutAll') {
      await signOutEveryone('Everyone signed out');
    } else throw new HttpError(400, 'Unknown setting');

    // a password change or sign-out bumps the session version: keep this admin signed in and verified
    await setSession(req, res, 'admin');
    const until = await setVerified(req, res);
    const st = await state(req); st.verifiedUntil = until; return st;
  },
});
