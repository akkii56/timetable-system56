/**
 * Workflow.gs
 * -----------
 * 1. Lecture cancellation / "I can't take this lecture" requests.
 *    A Faculty member can only mark a lecture as skipped AFTER a Coordinator
 *    or Super Admin approves the request — never unilaterally.
 * 2. Automatic tracking of hours actually conducted per faculty per course,
 *    derived straight from the Timetable sheet, so there's no separate
 *    ledger that can drift out of sync.
 */

// ---------------------------------------------------------------------------
// PART 1 — LECTURE CANCELLATION REQUEST WORKFLOW
// ---------------------------------------------------------------------------

/**
 * Faculty submits a request to skip a specific scheduled lecture.
 * Does NOT cancel anything by itself — only flags it Pending for approval.
 */
function requestLectureCancellation(token, timetableRowId, reason) {
  const user = requireRole_(token, ['Faculty']);

  const timetable = getAllRecords_(SHEETS.TIMETABLE);
  const row = timetable.find(function (r) { return r.RowID === timetableRowId; });
  if (!row) throw new Error('Lecture not found.');
  if (row.FacultyID !== user.linkedId) throw new Error('You can only request changes to your own lectures.');
  if (row.Status === 'Cancelled') throw new Error('This lecture is already cancelled.');
  if (row.Status === 'Conducted') throw new Error('This lecture has already taken place.');
  if (row.Status === 'PendingApproval') throw new Error('A request for this lecture is already pending.');
  if (new Date(normalizeDate_(row.Date) + ' ' + row.TimeSlot.split('-')[0]) < new Date()) {
    throw new Error('This lecture is already in the past.');
  }
  if (!reason || !reason.trim()) throw new Error('Please provide a reason for the request.');

  const requestId = Utilities.getUuid();
  appendRow_(getSheet_(SHEETS.LECTURE_REQUESTS), [
    requestId, timetableRowId, user.linkedId, row.CourseCode, row.Date, row.TimeSlot,
    reason.trim(), 'Pending', new Date(), '', '', ''
  ]);

  // Flag the lecture visibly so coordinators/other views see it's in limbo,
  // without actually cancelling it until someone approves.
  updateRowById_(SHEETS.TIMETABLE, 'RowID', timetableRowId, { Status: 'PendingApproval' });

  logAudit_(user.email, 'REQUEST_LECTURE_CANCELLATION', { timetableRowId: timetableRowId, reason: reason });
  notifyCoordinator_(row.Programme, user.name + ' has requested to skip ' + row.CourseCode + ' on ' + row.Date + ' (' + row.TimeSlot + '). Reason: ' + reason);

  return { success: true, requestId: requestId };
}

/** Coordinator/Super Admin — list of requests awaiting a decision, scoped to their programme. */
function getPendingRequests(token) {
  const user = requireRole_(token, ['SuperAdmin', 'Coordinator']);
  let requests = getAllRecords_(SHEETS.LECTURE_REQUESTS).filter(function (r) { return r.Status === 'Pending'; });

  if (user.role === 'Coordinator') {
    const facultyInProgramme = getAllRecords_(SHEETS.FACULTY)
      .filter(function (f) { return f.Programme === user.linkedId; })
      .map(function (f) { return f.FacultyID; });
    requests = requests.filter(function (r) { return facultyInProgramme.indexOf(r.FacultyID) !== -1; });
  }

  // Enrich with faculty name for display
  const facultyMap = {};
  getAllRecords_(SHEETS.FACULTY).forEach(function (f) { facultyMap[f.FacultyID] = f.FacultyName; });

  return requests.map(function (r) {
    return {
      requestId: r.RequestID, timetableRowId: r.TimetableRowID, facultyId: r.FacultyID,
      facultyName: facultyMap[r.FacultyID] || r.FacultyID, courseCode: r.CourseCode,
      date: r.Date, timeSlot: r.TimeSlot, reason: r.Reason, requestedAt: r.RequestedAt
    };
  });
}

/**
 * Coordinator/Super Admin decision. decision must be 'Approved' or 'Rejected'.
 * Approved  -> the underlying lecture is actually cancelled (frees the slot; a
 *              substitute or reschedule is then a separate manual/AI step).
 * Rejected  -> the lecture reverts to Published; faculty is expected to attend.
 */
function decideLectureRequest(token, requestId, decision, comments) {
  const user = requireRole_(token, ['SuperAdmin', 'Coordinator']);
  if (['Approved', 'Rejected'].indexOf(decision) === -1) throw new Error('Decision must be Approved or Rejected.');

  const requests = getAllRecords_(SHEETS.LECTURE_REQUESTS);
  const request = requests.find(function (r) { return r.RequestID === requestId; });
  if (!request) throw new Error('Request not found.');
  if (request.Status !== 'Pending') throw new Error('This request has already been decided.');

  const timetableRow = getAllRecords_(SHEETS.TIMETABLE).find(function (r) { return r.RowID === request.TimetableRowID; });
  if (!timetableRow) throw new Error('The underlying lecture record no longer exists.');
  requireProgrammeAccess_(user, timetableRow.Programme);

  updateRowById_(SHEETS.LECTURE_REQUESTS, 'RequestID', requestId, {
    Status: decision, DecidedBy: user.email, DecidedAt: new Date(), Comments: comments || ''
  });

  const newLectureStatus = decision === 'Approved' ? 'Cancelled' : 'Published';
  updateRowById_(SHEETS.TIMETABLE, 'RowID', request.TimetableRowID, { Status: newLectureStatus });

  logAudit_(user.email, 'DECIDE_LECTURE_REQUEST', { requestId: requestId, decision: decision });

  const facultyEmail = getFacultyEmail_(request.FacultyID);
  if (facultyEmail) {
    const msg = decision === 'Approved'
      ? 'Your request to skip ' + request.CourseCode + ' on ' + request.Date + ' has been approved. The lecture is now cancelled.'
      : 'Your request to skip ' + request.CourseCode + ' on ' + request.Date + ' has been rejected. Please attend as scheduled.' +
        (comments ? ' Note: ' + comments : '');
    sendMailSafe_(facultyEmail, 'Lecture Request ' + decision, msg);
  }

  return { success: true, newLectureStatus: newLectureStatus };
}

/** Faculty view: their own upcoming lectures, with request status if one exists. */
function getMyUpcomingLectures(token) {
  const user = requireRole_(token, ['Faculty']);
  const now = new Date();
  const timetable = getAllRecords_(SHEETS.TIMETABLE).filter(function (r) {
    return r.FacultyID === user.linkedId && r.Status !== 'Cancelled' && r.Status !== 'Conducted' &&
           new Date(r.Date) >= new Date(now.getFullYear(), now.getMonth(), now.getDate());
  });
  timetable.sort(function (a, b) {
    return new Date(normalizeDate_(a.Date) + ' ' + a.TimeSlot.split('-')[0]) - new Date(normalizeDate_(b.Date) + ' ' + b.TimeSlot.split('-')[0]);
  });

  return timetable.map(function (r) {
    return {
      rowId: r.RowID, date: normalizeDate_(r.Date), day: r.Day, timeSlot: r.TimeSlot, courseCode: r.CourseCode,
      division: r.Division, room: r.RoomNumber, status: r.Status
    };
  });
}

// ---------------------------------------------------------------------------
// PART 2 — CONDUCTED-HOURS TRACKING
// ---------------------------------------------------------------------------

/**
 * Time-driven trigger target: run this daily (or hourly) via
 * Triggers -> Add Trigger -> autoMarkPastLecturesConducted -> Time-driven.
 * Any lecture whose end time has passed and is still 'Published' is marked
 * 'Conducted' — that's what counts toward a faculty member's hour tally.
 * Cancelled / PendingApproval lectures are correctly excluded.
 */
function autoMarkPastLecturesConducted() {
  const sheet = getSheet_(SHEETS.TIMETABLE);
  const data = sheet.getDataRange().getValues();
  const headers = data[0];
  const dateCol = headers.indexOf('Date'), slotCol = headers.indexOf('TimeSlot'), statusCol = headers.indexOf('Status');
  const now = new Date();
  let updatedCount = 0;

  for (let r = 1; r < data.length; r++) {
    if (data[r][statusCol] !== 'Published') continue;
    const endTime = String(data[r][slotCol]).split('-')[1];
    const lectureEnd = new Date(normalizeDate_(data[r][dateCol]) + ' ' + endTime);
    if (lectureEnd < now) {
      sheet.getRange(r + 1, statusCol + 1).setValue('Conducted');
      updatedCount++;
    }
  }
  Logger.log('autoMarkPastLecturesConducted: marked ' + updatedCount + ' lecture(s) as Conducted.');
  return updatedCount;
}

/** Faculty can pull their own; Coordinator/SuperAdmin can pull anyone's. */
function getFacultyCourseHours(token, facultyId) {
  const user = requireRole_(token, ['SuperAdmin', 'Coordinator', 'Faculty']);
  const targetFacultyId = facultyId || user.linkedId;
  if (user.role === 'Faculty' && targetFacultyId !== user.linkedId) {
    throw new Error('Faculty can only view their own hours.');
  }

  const rows = getAllRecords_(SHEETS.TIMETABLE).filter(function (r) { return r.FacultyID === targetFacultyId; });
  const byCourse = {};

  rows.forEach(function (r) {
    if (!byCourse[r.CourseCode]) {
      byCourse[r.CourseCode] = { courseCode: r.CourseCode, hoursConducted: 0, lecturesConducted: 0, hoursScheduledTotal: 0, hoursCancelled: 0 };
    }
    const hrs = Number(r.DurationHours || 1);
    byCourse[r.CourseCode].hoursScheduledTotal += hrs;
    if (r.Status === 'Conducted') {
      byCourse[r.CourseCode].hoursConducted += hrs;
      byCourse[r.CourseCode].lecturesConducted += 1;
    } else if (r.Status === 'Cancelled') {
      byCourse[r.CourseCode].hoursCancelled += hrs;
    }
  });

  return Object.keys(byCourse).map(function (k) { return byCourse[k]; });
}

// ---------------------------------------------------------------------------
// HELPERS
// ---------------------------------------------------------------------------

function getFacultyEmail_(facultyId) {
  const f = getAllRecords_(SHEETS.FACULTY).find(function (x) { return x.FacultyID === facultyId; });
  return f ? f.Email : null;
}

/**
 * Notifies every Coordinator actually logged in for this programme — derived
 * live from the Users sheet, not from Programmes.CoordinatorEmail. That field
 * is only ever set at initial seeding; if a Super Admin creates a new (or
 * additional) Coordinator login via the Users page later, this way the
 * notification correctly reaches them without anything needing to be kept
 * in sync by hand.
 */
function notifyCoordinator_(programmeId, message) {
  const coordinators = getAllRecords_(SHEETS.USERS).filter(function (u) {
    return u.Role === 'Coordinator' && u.LinkedID === programmeId;
  });
  coordinators.forEach(function (u) {
    sendMailSafe_(u.Email, 'Lecture Request Awaiting Approval', message);
  });
}

/** Wraps MailApp so a quota error or missing permission doesn't crash the calling workflow. */
function sendMailSafe_(to, subject, body) {
  try {
    MailApp.sendEmail(to, subject, body);
  } catch (err) {
    Logger.log('Email not sent (' + subject + ' to ' + to + '): ' + err.message);
  }
}
