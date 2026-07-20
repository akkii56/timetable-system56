/**
 * Auth.gs
 * -------
 * Simple email/password login with session tokens stored in CacheService.
 * NOTE: This is a lightweight scheme suitable for an internal institutional
 * tool. For production hardening, consider Google Workspace SSO (Session.getActiveUser())
 * restricted to your domain instead of custom passwords.
 *
 * Uses CacheService.getScriptCache() rather than getUserCache() deliberately:
 * our session token is already a random UUID and IS the security boundary —
 * nobody can use a session without knowing its exact token string. Layering
 * Google's per-visitor user-cache partitioning on top adds no real security
 * benefit, and that partitioning's exact behavior depends on the web app's
 * "Execute as" deployment setting in ways that aren't worth the risk here.
 * getScriptCache() is unambiguously shared across every execution, so a
 * token written during login is always found by a later request, regardless
 * of deployment settings.
 */

const SESSION_DURATION_SECONDS = 6 * 60 * 60; // 6 hours

/** Very simple salted hash. Not cryptographically bulletproof, but avoids storing plaintext. */
function hashPassword_(password) {
  const salt = 'ttms-salt-v1-';
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + password);
  return digest.map(function (b) { return (b < 0 ? b + 256 : b).toString(16).padStart(2, '0'); }).join('');
}

/**
 * Called from Login.html via google.script.run.
 * Returns { success, token, role, name, linkedId, error }
 */
function loginUser(email, password) {
  email = String(email || '').trim().toLowerCase();
  const users = getAllRecords_(SHEETS.USERS);
  const user = users.find(function (u) { return String(u.Email).trim().toLowerCase() === email; });

  if (!user || user.PasswordHash !== hashPassword_(password)) {
    Logger.log('Login failed for ' + email + ' — ' + (user ? 'password mismatch' : 'no such user'));
    return { success: false, error: 'Invalid email or password.' };
  }

  const token = Utilities.getUuid();
  CacheService.getScriptCache().put(token, JSON.stringify({
    email: user.Email, role: user.Role, linkedId: user.LinkedID, name: user.Name
  }), SESSION_DURATION_SECONDS);

  logAudit_(user.Email, 'LOGIN', {});
  Logger.log('Login succeeded for ' + user.Email + ' (role: ' + user.Role + ')');

  return { success: true, token: token, role: user.Role, name: user.Name, linkedId: user.LinkedID };
}

/** Validates a session token and returns the user object, or null if invalid/expired. */
function getSessionUser_(token) {
  if (!token) return null;
  const cached = CacheService.getScriptCache().get(token);
  return cached ? JSON.parse(cached) : null;
}

/**
 * Public "who am I" check. Every page calls this once on load with whatever
 * token it has, rather than trusting a client-side cached copy of role/name —
 * see the note in each page's <script> about why sessionStorage alone isn't
 * reliable across Apps Script's page-to-page navigations.
 */
function getCurrentUser(token) {
  const user = getSessionUser_(token);
  if (!user) {
    Logger.log('getCurrentUser: no session found for token ' + token);
    throw new Error('Session expired. Please log in again.');
  }
  return { success: true, email: user.email, role: user.role, name: user.name, linkedId: user.linkedId };
}

function logoutUser(token) {
  CacheService.getScriptCache().remove(token);
  return { success: true };
}

/**
 * Role-guard helper. Throws if the session doesn't have one of the allowed roles.
 * Use at the top of any privileged server function, e.g.:
 *   const user = requireRole_(token, ['SuperAdmin', 'Coordinator']);
 */
function requireRole_(token, allowedRoles) {
  const user = getSessionUser_(token);
  if (!user) throw new Error('Session expired. Please log in again.');
  if (allowedRoles.indexOf(user.role) === -1) {
    throw new Error('Permission denied: this action requires role ' + allowedRoles.join(' or ') + '.');
  }
  return user;
}

/**
 * A Coordinator may only act on their own programme. Throws otherwise.
 * SuperAdmin bypasses this check.
 */
function requireProgrammeAccess_(user, programmeId) {
  if (user.role === 'SuperAdmin') return true;
  if (user.role === 'Coordinator' && user.linkedId === programmeId) return true;
  throw new Error('Permission denied: you do not manage programme ' + programmeId + '.');
}
