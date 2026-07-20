/**
 * UsersBackend.gs
 * --------
 * Creating logins and managing passwords, so nobody ever needs to hand-edit
 * the Users sheet or understand password hashing. Before this file existed,
 * the ONLY way to get a new login was to manually add a row to the Users
 * sheet — and the natural thing to type into the PasswordHash column is the
 * actual password, not a SHA-256 hash of it, which then can never log in.
 * That's almost certainly why login was failing.
 *
 * Permission model:
 * - Super Admin can create/reset/delete any login.
 * - Coordinator can create/reset/delete Faculty logins, but ONLY for
 *   faculty within their own programme — matches the scoping used
 *   everywhere else in this project. Coordinators cannot create other
 *   Coordinator or Super Admin logins.
 * - Any logged-in user can change their OWN password (requires knowing
 *   the current one).
 */

const MIN_PASSWORD_LENGTH = 6;

/**
 * user: { name, email, password, role, linkedId }
 * role must be 'SuperAdmin', 'Coordinator', or 'Faculty'.
 * For 'Faculty', linkedId must be a real FacultyID. For 'Coordinator',
 * linkedId must be a real ProgrammeID. For 'SuperAdmin', linkedId is ignored.
 */
function createUserLogin(token, user) {
  const actor = requireRole_(token, ['SuperAdmin', 'Coordinator']);
  const email = String(user.email || '').trim().toLowerCase();
  const role = user.role;

  if (!user.name || !email || !user.password) throw new Error('Name, email, and password are required.');
  if (user.password.length < MIN_PASSWORD_LENGTH) throw new Error('Password must be at least ' + MIN_PASSWORD_LENGTH + ' characters.');
  if (['SuperAdmin', 'Coordinator', 'Faculty'].indexOf(role) === -1) throw new Error('Invalid role.');

  if (role !== 'Faculty' && actor.role !== 'SuperAdmin') {
    throw new Error('Only a Super Admin can create ' + role + ' logins.');
  }

  let linkedId = user.linkedId || '';
  if (role === 'Faculty') {
    const faculty = getAllRecords_(SHEETS.FACULTY).find(function (f) { return f.FacultyID === linkedId; });
    if (!faculty) throw new Error('Select a valid faculty member to link this login to.');
    if (actor.role === 'Coordinator') requireProgrammeAccess_(actor, faculty.Programme);
  } else if (role === 'Coordinator') {
    const programme = getAllRecords_(SHEETS.PROGRAMMES).find(function (p) { return p.ProgrammeID === linkedId; });
    if (!programme) throw new Error('Select a valid programme for this coordinator login.');
  } else {
    linkedId = 'ADMIN';
  }

  const existing = getAllRecords_(SHEETS.USERS).find(function (u) { return String(u.Email).trim().toLowerCase() === email; });
  if (existing) throw new Error('A login for ' + email + ' already exists.');

  appendRow_(getSheet_(SHEETS.USERS), [email, hashPassword_(user.password), role, linkedId, user.name.trim()]);
  logAudit_(actor.email, 'CREATE_USER_LOGIN', { email: email, role: role, linkedId: linkedId });
  return { success: true };
}

/** Super Admin/Coordinator resetting someone ELSE's password (they choose the new one and communicate it out-of-band). */
function resetUserPassword(token, targetEmail, newPassword) {
  const actor = requireRole_(token, ['SuperAdmin', 'Coordinator']);
  if (!newPassword || newPassword.length < MIN_PASSWORD_LENGTH) throw new Error('Password must be at least ' + MIN_PASSWORD_LENGTH + ' characters.');

  const email = String(targetEmail || '').trim().toLowerCase();
  const target = getAllRecords_(SHEETS.USERS).find(function (u) { return String(u.Email).trim().toLowerCase() === email; });
  if (!target) throw new Error('User not found.');

  if (target.Role !== 'Faculty' && actor.role !== 'SuperAdmin') {
    throw new Error('Only a Super Admin can reset a ' + target.Role + ' login.');
  }
  if (target.Role === 'Faculty' && actor.role === 'Coordinator') {
    const faculty = getAllRecords_(SHEETS.FACULTY).find(function (f) { return f.FacultyID === target.LinkedID; });
    if (!faculty) throw new Error('Linked faculty record not found.');
    requireProgrammeAccess_(actor, faculty.Programme);
  }

  updateRowById_(SHEETS.USERS, 'Email', target.Email, { PasswordHash: hashPassword_(newPassword) });
  logAudit_(actor.email, 'RESET_USER_PASSWORD', { email: target.Email });
  return { success: true };
}

/** Self-service — any logged-in user changing their own password, must know the current one. */
function changeMyPassword(token, currentPassword, newPassword) {
  const actor = requireRole_(token, ['SuperAdmin', 'Coordinator', 'Faculty']);
  if (!newPassword || newPassword.length < MIN_PASSWORD_LENGTH) throw new Error('New password must be at least ' + MIN_PASSWORD_LENGTH + ' characters.');

  const users = getAllRecords_(SHEETS.USERS);
  const me = users.find(function (u) { return String(u.Email).trim().toLowerCase() === actor.email.trim().toLowerCase(); });
  if (!me) throw new Error('Account not found.');
  if (me.PasswordHash !== hashPassword_(currentPassword)) throw new Error('Current password is incorrect.');

  updateRowById_(SHEETS.USERS, 'Email', me.Email, { PasswordHash: hashPassword_(newPassword) });
  logAudit_(actor.email, 'CHANGE_OWN_PASSWORD', {});
  return { success: true };
}

/** Super Admin sees everyone. Coordinator sees only Faculty logins within their own programme. Never returns PasswordHash. */
function listUsers(token) {
  const actor = requireRole_(token, ['SuperAdmin', 'Coordinator']);
  let users = getAllRecords_(SHEETS.USERS);

  if (actor.role === 'Coordinator') {
    const myFacultyIds = getAllRecords_(SHEETS.FACULTY)
      .filter(function (f) { return f.Programme === actor.linkedId; })
      .map(function (f) { return f.FacultyID; });
    users = users.filter(function (u) { return u.Role === 'Faculty' && myFacultyIds.indexOf(u.LinkedID) !== -1; });
  }

  return users.map(function (u) { return { email: u.Email, role: u.Role, linkedId: u.LinkedID, name: u.Name }; });
}

function deleteUserLogin(token, targetEmail) {
  const actor = requireRole_(token, ['SuperAdmin', 'Coordinator']);
  const email = String(targetEmail || '').trim().toLowerCase();
  const target = getAllRecords_(SHEETS.USERS).find(function (u) { return String(u.Email).trim().toLowerCase() === email; });
  if (!target) throw new Error('User not found.');
  if (email === actor.email.trim().toLowerCase()) throw new Error('You cannot delete your own login while logged in as it.');

  if (target.Role !== 'Faculty' && actor.role !== 'SuperAdmin') {
    throw new Error('Only a Super Admin can delete a ' + target.Role + ' login.');
  }
  if (target.Role === 'Faculty' && actor.role === 'Coordinator') {
    const faculty = getAllRecords_(SHEETS.FACULTY).find(function (f) { return f.FacultyID === target.LinkedID; });
    if (!faculty) throw new Error('Linked faculty record not found.');
    requireProgrammeAccess_(actor, faculty.Programme);
  }

  const removed = deleteRowMatching_(SHEETS.USERS, { Email: target.Email });
  if (!removed) throw new Error('Could not remove login.');
  logAudit_(actor.email, 'DELETE_USER_LOGIN', { email: target.Email });
  return { success: true };
}

/** For the "link to" dropdown when creating a Faculty login — Coordinators only see their own programme's faculty. */
function getFacultyForLinking(token) {
  const actor = requireRole_(token, ['SuperAdmin', 'Coordinator']);
  const existingEmails = getAllRecords_(SHEETS.USERS).map(function (u) { return u.LinkedID; });
  let faculty = getAllRecords_(SHEETS.FACULTY);
  if (actor.role === 'Coordinator') {
    faculty = faculty.filter(function (f) { return f.Programme === actor.linkedId; });
  }
  return faculty
    .filter(function (f) { return existingEmails.indexOf(f.FacultyID) === -1; }) // hide faculty who already have a login
    .map(function (f) { return { facultyId: f.FacultyID, facultyName: f.FacultyName, programme: f.Programme }; });
}
