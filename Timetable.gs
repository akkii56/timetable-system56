/**
 * Timetable.gs
 * ------------
 * Backend for the manual drag-and-drop calendar (Calendar.html). Every
 * create/move/update goes through validateAssignment() in ConflictEngine.gs
 * — the exact same rules the automatic generator uses — so the calendar and
 * the AI generator can never disagree about what's allowed.
 */

/** Events for FullCalendar, scoped by role: Faculty see only their own lectures. */
function getTimetableEvents(token, programmeId, startDate, endDate) {
  const user = requireRole_(token, ['SuperAdmin', 'Coordinator', 'Faculty']);
  if (user.role !== 'Faculty') requireProgrammeAccess_(user, programmeId);

  let rows = getAllRecords_(SHEETS.TIMETABLE).filter(function (r) {
    const d = normalizeDate_(r.Date);
    return r.Programme === programmeId && r.Status !== 'Cancelled' && d >= startDate && d <= endDate;
  });
  if (user.role === 'Faculty') {
    rows = rows.filter(function (r) { return r.FacultyID === user.linkedId; });
  }

  const facultyMap = {};
  getAllRecords_(SHEETS.FACULTY).forEach(function (f) { facultyMap[f.FacultyID] = f.FacultyName; });

  const colors = { Draft: '#adb5bd', Published: '#2b8a3e', PendingApproval: '#d4af37', Conducted: '#2b5f8a' };

  return rows.map(function (r) {
    const parts = r.TimeSlot.split('-');
    const dateStr = normalizeDate_(r.Date);
    return {
      id: r.RowID,
      title: r.CourseCode + ' · ' + r.Division,
      start: dateStr + 'T' + parts[0] + ':00',
      end: dateStr + 'T' + parts[1] + ':00',
      backgroundColor: colors[r.Status] || '#6c757d',
      borderColor: colors[r.Status] || '#6c757d',
      editable: user.role !== 'Faculty' && (r.Status === 'Draft' || r.Status === 'Published'),
      extendedProps: {
        courseCode: r.CourseCode, facultyId: r.FacultyID, facultyName: facultyMap[r.FacultyID] || r.FacultyID,
        room: r.RoomNumber, division: r.Division, status: r.Status, semester: r.Semester,
        durationHours: r.DurationHours
      }
    };
  });
}

/** Dropdown data for the "add lecture" modal. */
function getSchedulingOptions(token, programmeId) {
  const user = requireRole_(token, ['SuperAdmin', 'Coordinator']);
  requireProgrammeAccess_(user, programmeId);

  const courses = getAllRecords_(SHEETS.COURSES).filter(function (c) { return c.Programme === programmeId; });
  const faculty = getAllRecords_(SHEETS.FACULTY).filter(function (f) { return f.Programme === programmeId; });
  const rooms = getAllRecords_(SHEETS.CLASSROOMS).filter(function (r) { return !r.Programme || r.Programme === programmeId; });
  const programme = getAllRecords_(SHEETS.PROGRAMMES).find(function (p) { return p.ProgrammeID === programmeId; });
  const divisions = programme ? String(programme.Division).split(',').map(function (d) { return d.trim(); }) : [];

  return {
    courses: courses.map(function (c) { return { courseCode: c.CourseCode, courseName: c.CourseName, facultyAssigned: c.FacultyAssigned, requiresLab: c.RequiresLab, semester: c.Semester }; }),
    faculty: faculty.map(function (f) { return { facultyId: f.FacultyID, facultyName: f.FacultyName }; }),
    rooms: rooms.map(function (r) { return { roomNumber: r.RoomNumber, type: r.Type }; }),
    divisions: divisions,
    teachingSlots: TEACHING_SLOTS,
    labSlots: LAB_SLOTS
  };
}

/** Computes hours from any 'HH:MM-HH:MM' string — works for any custom time, not just the fixed grid. */
function timeSlotDurationHours_(timeSlot) {
  const parts = String(timeSlot).split('-');
  if (parts.length < 2) return 1;
  return (timeToMinutes_(parts[1]) - timeToMinutes_(parts[0])) / 60;
}

/** Manually add one lecture, at ANY start/end time — not limited to the AI generator's fixed slot grid. Blocked on RED, allowed-with-warning on YELLOW. */
function createLecture(token, lecture) {
  const user = requireRole_(token, ['SuperAdmin', 'Coordinator']);
  requireProgrammeAccess_(user, lecture.programme);

  const durationHours = timeSlotDurationHours_(lecture.timeSlot);
  if (!(durationHours > 0)) throw new Error('End time must be after start time.');

  const assignment = {
    date: lecture.date, day: dayNameOf_(lecture.date), timeSlot: lecture.timeSlot, programme: lecture.programme,
    semester: lecture.semester, division: lecture.division, courseCode: lecture.courseCode,
    facultyId: lecture.facultyId, roomNumber: lecture.roomNumber, excludeRowId: null
  };
  const verdict = validateAssignment(assignment);
  if (verdict.status === 'RED') {
    throw new Error('Cannot schedule: ' + verdict.blocking.map(function (b) { return b.message; }).join('; '));
  }

  const rowId = Utilities.getUuid();
  appendRow_(getSheet_(SHEETS.TIMETABLE), [
    rowId, lecture.date, assignment.day, lecture.timeSlot, lecture.programme, lecture.semester, lecture.division,
    lecture.courseCode, lecture.facultyId, lecture.roomNumber, durationHours, 'Draft', user.email, new Date()
  ]);
  logAudit_(user.email, 'MANUAL_CREATE_LECTURE', assignment);

  return { success: true, rowId: rowId, warnings: verdict.warnings.map(function (w) { return w.message; }) };
}

/**
 * Single validated path for every kind of manual edit: drag-move (date/time),
 * resize (time only), or the edit panel (faculty/room, and — this was
 * previously a bug — date/time too, since the edit panel showed those fields
 * but never actually sent them). Pass only the fields that changed; anything
 * omitted keeps its current value. DurationHours is always recomputed from
 * the actual time span, so it can never drift out of sync with reality.
 */
function updateLectureAssignment(token, rowId, updates) {
  const user = requireRole_(token, ['SuperAdmin', 'Coordinator']);
  const row = getAllRecords_(SHEETS.TIMETABLE).find(function (r) { return r.RowID === rowId; });
  if (!row) throw new Error('Lecture not found.');
  requireProgrammeAccess_(user, row.Programme);
  if (row.Status === 'Cancelled' || row.Status === 'Conducted' || row.Status === 'PendingApproval') {
    throw new Error('Cannot modify a ' + row.Status + ' lecture.');
  }

  const date = updates.date || normalizeDate_(row.Date);
  const timeSlot = updates.timeSlot || row.TimeSlot;
  const facultyId = updates.facultyId || row.FacultyID;
  const roomNumber = updates.roomNumber || row.RoomNumber;
  const durationHours = timeSlotDurationHours_(timeSlot);
  if (!(durationHours > 0)) throw new Error('End time must be after start time.');

  const assignment = {
    date: date, day: dayNameOf_(date), timeSlot: timeSlot, programme: row.Programme, semester: row.Semester,
    division: row.Division, courseCode: row.CourseCode, facultyId: facultyId, roomNumber: roomNumber, excludeRowId: rowId
  };
  const verdict = validateAssignment(assignment);
  if (verdict.status === 'RED') {
    throw new Error('Cannot update: ' + verdict.blocking.map(function (b) { return b.message; }).join('; '));
  }

  updateRowById_(SHEETS.TIMETABLE, 'RowID', rowId, {
    Date: date, Day: assignment.day, TimeSlot: timeSlot, FacultyID: facultyId, RoomNumber: roomNumber, DurationHours: durationHours
  });
  logAudit_(user.email, 'MANUAL_UPDATE_LECTURE', { rowId: rowId, updates: updates });

  // Only notify for changes to a lecture that was already Published — a coordinator
  // adjusting Draft lectures while still building the timetable shouldn't spam faculty.
  if (row.Status === 'Published') {
    notifyLectureChange_(row, date, timeSlot, facultyId, roomNumber);
  }

  return { success: true, warnings: verdict.warnings.map(function (w) { return w.message; }) };
}

/** Emails only the faculty actually affected by what changed — reassignment notifies both the old and new faculty; a pure time/room move notifies the current faculty once. */
function notifyLectureChange_(oldRow, newDate, newTimeSlot, newFacultyId, newRoomNumber) {
  const facultyMap = {};
  getAllRecords_(SHEETS.FACULTY).forEach(function (f) { facultyMap[f.FacultyID] = f; });

  const facultyChanged = oldRow.FacultyID !== newFacultyId;
  const oldDate = normalizeDate_(oldRow.Date);
  const timeChanged = oldDate !== newDate || oldRow.TimeSlot !== newTimeSlot;
  const roomChanged = oldRow.RoomNumber !== newRoomNumber;
  if (!facultyChanged && !timeChanged && !roomChanged) return;

  if (facultyChanged) {
    const oldFaculty = facultyMap[oldRow.FacultyID];
    if (oldFaculty && oldFaculty.Email) {
      sendMailSafe_(oldFaculty.Email, 'Lecture Reassigned',
        'You have been unassigned from ' + oldRow.CourseCode + ' (' + oldRow.Division + '), previously on ' + oldDate + ' ' + oldRow.TimeSlot + '.');
    }
    const newFaculty = facultyMap[newFacultyId];
    if (newFaculty && newFaculty.Email) {
      sendMailSafe_(newFaculty.Email, 'New Lecture Assigned',
        'You have been assigned ' + oldRow.CourseCode + ' (' + oldRow.Division + ') on ' + newDate + ' ' + newTimeSlot + ' in ' + newRoomNumber + '.');
    }
  } else {
    const faculty = facultyMap[newFacultyId];
    if (faculty && faculty.Email) {
      sendMailSafe_(faculty.Email, 'Lecture Rescheduled',
        'Your lecture ' + oldRow.CourseCode + ' (' + oldRow.Division + '), previously ' + oldDate + ' ' + oldRow.TimeSlot +
        ', has moved to ' + newDate + ' ' + newTimeSlot + ' in ' + newRoomNumber + '.');
    }
  }
}

/** Drag-and-drop move: thin wrapper over updateLectureAssignment so existing calls (and FullCalendar's eventDrop) keep working unchanged. */
function moveLecture(token, rowId, newDate, newTimeSlot) {
  return updateLectureAssignment(token, rowId, { date: newDate, timeSlot: newTimeSlot });
}

/** Direct cancellation by a Coordinator/SuperAdmin (distinct from the Faculty request flow). */
function cancelLecture(token, rowId) {
  const user = requireRole_(token, ['SuperAdmin', 'Coordinator']);
  const row = getAllRecords_(SHEETS.TIMETABLE).find(function (r) { return r.RowID === rowId; });
  if (!row) throw new Error('Lecture not found.');
  requireProgrammeAccess_(user, row.Programme);

  const wasPublished = row.Status === 'Published';
  updateRowById_(SHEETS.TIMETABLE, 'RowID', rowId, { Status: 'Cancelled' });
  logAudit_(user.email, 'MANUAL_CANCEL_LECTURE', { rowId: rowId });

  if (wasPublished) {
    const faculty = getAllRecords_(SHEETS.FACULTY).find(function (f) { return f.FacultyID === row.FacultyID; });
    if (faculty && faculty.Email) {
      sendMailSafe_(faculty.Email, 'Lecture Cancelled',
        'Your lecture ' + row.CourseCode + ' (' + row.Division + ') on ' + normalizeDate_(row.Date) + ' ' + row.TimeSlot + ' has been cancelled.');
    }
  }
  return { success: true };
}

/** Moves every Draft lecture for a programme within [weekStartDate, +6 days] to Published, then sends each affected faculty ONE digest email — not one email per lecture. */
function publishTimetable(token, programmeId, weekStartDate) {
  const user = requireRole_(token, ['SuperAdmin', 'Coordinator']);
  requireProgrammeAccess_(user, programmeId);

  const sheet = getSheet_(SHEETS.TIMETABLE);
  const data = sheet.getDataRange().getValues();
  const headers = data[0];
  const progCol = headers.indexOf('Programme'), dateCol = headers.indexOf('Date'), statusCol = headers.indexOf('Status'),
        dayCol = headers.indexOf('Day'), slotCol = headers.indexOf('TimeSlot'), courseCol = headers.indexOf('CourseCode'),
        facCol = headers.indexOf('FacultyID'), roomCol = headers.indexOf('RoomNumber'), divCol = headers.indexOf('Division');
  const start = new Date(weekStartDate);
  const end = new Date(weekStartDate);
  end.setDate(end.getDate() + 6);

  const publishedByFaculty = {};
  let count = 0;
  for (let r = 1; r < data.length; r++) {
    if (data[r][progCol] !== programmeId || data[r][statusCol] !== 'Draft') continue;
    const d = new Date(normalizeDate_(data[r][dateCol]));
    if (d >= start && d <= end) {
      sheet.getRange(r + 1, statusCol + 1).setValue('Published');
      count++;
      const facultyId = data[r][facCol];
      if (!publishedByFaculty[facultyId]) publishedByFaculty[facultyId] = [];
      publishedByFaculty[facultyId].push({
        day: data[r][dayCol], timeSlot: data[r][slotCol], courseCode: data[r][courseCol],
        room: data[r][roomCol], division: data[r][divCol]
      });
    }
  }

  logAudit_(user.email, 'PUBLISH_TIMETABLE', { programmeId: programmeId, weekStartDate: weekStartDate, publishedCount: count });

  const facultyMap = {};
  getAllRecords_(SHEETS.FACULTY).forEach(function (f) { facultyMap[f.FacultyID] = f; });
  Object.keys(publishedByFaculty).forEach(function (facultyId) {
    const faculty = facultyMap[facultyId];
    if (!faculty || !faculty.Email) return;
    const lectures = publishedByFaculty[facultyId];
    const lines = lectures.map(function (l) { return '- ' + l.day + ' ' + l.timeSlot + ': ' + l.courseCode + ' (' + l.division + ') in ' + l.room; });
    sendMailSafe_(faculty.Email, 'Timetable Published — ' + lectures.length + ' lecture(s) this week',
      'Your timetable for the week of ' + weekStartDate + ' has been published:\n\n' + lines.join('\n'));
  });

  return { success: true, publishedCount: count };
}
