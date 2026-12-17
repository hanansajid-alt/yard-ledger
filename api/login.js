import { route, checkPassword, setSession, isAuthed, HttpError } from './_lib.js';

export default route({
  // Is this browser signed in?
  GET: async (req) => ({ authed: isAuthed(req) }),

  // Sign in with the admin password.
  POST: async (req, res, body) => {
    if (!checkPassword(body.password)) {
      await new Promise(r => setTimeout(r, 700)); // slow down guessing
      throw new HttpError(401, 'Wrong password');
    }
    setSession(req, res);
    return { ok: true };
  },
}, { auth: false });
