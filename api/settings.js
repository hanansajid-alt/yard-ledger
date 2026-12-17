// Admin settings. Opening them needs the admin password again (valid 10 minutes).
import {
  route, query, HttpError, needAdmin, needVerified, verifiedUntil, setVerified, clearVerified, setSession,
  isAdminPassword, roleForPassword, setPassword, turnOffSalesman, signOutEveryone, setSetting, getSettings,
  passwordInfo, lockHours, MIN_LOCK_HOURS, MAX_LOCK_HOURS,
} from './_lib.js';

const slow = () => new Promise(r => setTimeout(r, 700));
function checkNew(pw) {
  const p = String(pw || '');
  if (p.length < 8) throw new HttpError(400, 'Use at least 8 characters');
  if (p.length > 200) throw new HttpError(400, 'Password is too long');
  if (!/[a-zA-Z]/.test(p) || !/\d/.test(p)) throw new HttpError(400, 'Use both letters and numbers');
  return p;
}

async function state(req) {
  const s = await getSettings(true);
  const log = await query(`SELECT at, what FROM settings_log ORDER BY at DESC, id DESC LIMIT 20`);
  return { ...passwordInfo(s), lockHours: await lockHours(), minLock: MIN_LOCK_HOURS, maxLock: MAX_LOCK_HOURS,
    verifiedUntil: await verifiedUntil(req), log: log.rows };
}

export default route({
  GET: async (req) => { await needVerified(req); return state(req); },

  POST: async (req, res, body) => {
    needAdmin(req);
    const a = body.action;

    if (a === 'verify') {
      if (!(await isAdminPassword(body.password))) { await slow(); throw new HttpError(403, 'Wrong admin password'); }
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
    } else if (a === 'signOutAll') {
      await signOutEveryone('Everyone signed out');
    } else throw new HttpError(400, 'Unknown setting');

    // a password change or sign-out bumps the session version: keep this admin signed in and verified
    await setSession(req, res, 'admin');
    const until = await setVerified(req, res);
    const st = await state(req); st.verifiedUntil = until; return st;
  },
});
