import { route, roleForPassword, setSession, getRole, HttpError } from './_lib.js';

export default route({
  // Is this browser signed in, and as whom?
  GET: async (req) => { const role = await getRole(req); return { authed: !!role, role }; },

  // Sign in. The password decides the role: admin or salesman.
  POST: async (req, res, body) => {
    const role = await roleForPassword(body.password);
    if (!role) {
      await new Promise(r => setTimeout(r, 700)); // slow down guessing
      throw new HttpError(401, 'Wrong password');
    }
    await setSession(req, res, role);
    return { ok: true, role };
  },
}, { auth: false });
