/**
 * SettingsBackend.gs
 * -----------
 * Holiday calendar and event management. These directly feed the conflict
 * engine (HOLIDAY and EVENT_CONFLICT checks in ConflictEngine.gs) but
 * previously had no UI at all — someone had to hand-edit the Sheet, which is
 * both error-prone and invisible to Coordinators who don't have edit access
 * to the underlying spreadsheet.
 *
 * Holidays are institution-wide, so only a Super Admin can add/remove them
 * (a Coordinator can still view the list). Events are programme-scoped, so
 * a Coordinator manages their own programme's events same as everywhere else.
 */

// ---------------------------------------------------------------------------
// HOLIDAYS
// ---------------------------------------------------------------------------

function getHolidays(token) {
  requireRole_(token, ['SuperAdmin', 'Coordinator']);
  return getAllRecords_(SHEETS.HOLIDAYS)
    .map(function (h) { return { date: normalizeDate_(h.Date), name: h.HolidayName, type: h.Type }; })
    .sort(function (a, b) { return a.date < b.date ? -1 : 1; });
}

function addHoliday(token, date, name, type) {
  const user = requireRole_(token, ['SuperAdmin']);
  if (!date || !name) throw new Error('Date and name are required.');
  appendRow_(getSheet_(SHEETS.HOLIDAYS), [date, name.trim(), type || 'Public']);
  logAudit_(user.email, 'ADD_HOLIDAY', { date: date, name: name, type: type });
  return { success: true };
}

function deleteHoliday(token, date, name) {
  const user = requireRole_(token, ['SuperAdmin']);
  const removed = deleteRowMatching_(SHEETS.HOLIDAYS, { Date: date, HolidayName: name });
  if (!removed) throw new Error('Holiday not found.');
  logAudit_(user.email, 'DELETE_HOLIDAY', { date: date, name: name });
  return { success: true };
}

// ---------------------------------------------------------------------------
// EVENTS
// ---------------------------------------------------------------------------

function getEvents(token, programmeId) {
  const user = requireRole_(token, ['SuperAdmin', 'Coordinator']);
  requireProgrammeAccess_(user, programmeId);
  return getAllRecords_(SHEETS.EVENTS)
    .filter(function (e) { return e.Programme === programmeId; })
    .map(function (e) {
      return {
        eventName: e.EventName, programme: e.Programme, date: normalizeDate_(e.Date),
        startTime: e.StartTime, endTime: e.EndTime, venue: e.Venue,
        facultyInvolved: e.FacultyInvolved, studentBatch: e.StudentBatch, priority: e.Priority
      };
    })
    .sort(function (a, b) { return a.date < b.date ? -1 : 1; });
}

/** event: { eventName, programme, date, startTime, endTime, venue, facultyInvolved, studentBatch, priority } */
function addEvent(token, event) {
  const user = requireRole_(token, ['SuperAdmin', 'Coordinator']);
  requireProgrammeAccess_(user, event.programme);
  if (!event.eventName || !event.date || !event.startTime || !event.endTime) {
    throw new Error('Name, date, start time and end time are required.');
  }
  if (event.endTime <= event.startTime) throw new Error('End time must be after start time.');

  appendRow_(getSheet_(SHEETS.EVENTS), [
    event.eventName.trim(), event.programme, event.date, event.startTime, event.endTime,
    event.venue || '', event.facultyInvolved || '', event.studentBatch || '', event.priority || 'Medium'
  ]);
  logAudit_(user.email, 'ADD_EVENT', event);
  return { success: true };
}

function deleteEvent(token, eventName, programmeId, date, startTime) {
  const user = requireRole_(token, ['SuperAdmin', 'Coordinator']);
  requireProgrammeAccess_(user, programmeId);
  const removed = deleteRowMatching_(SHEETS.EVENTS, {
    EventName: eventName, Programme: programmeId, Date: date, StartTime: startTime
  });
  if (!removed) throw new Error('Event not found.');
  logAudit_(user.email, 'DELETE_EVENT', { eventName: eventName, programmeId: programmeId, date: date });
  return { success: true };
}
