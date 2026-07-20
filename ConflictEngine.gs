/**
 * ConflictEngine.gs
 * -----------------
 * The single source of truth for "is this assignment allowed?".
 * Every path that writes to the Timetable sheet — the AI generator AND the
 * manual drag-and-drop builder — must call validateAssignment() first.
 *
 * Returns a structured verdict:
 *   {
 *     status: 'RED' | 'YELLOW' | 'GREEN',
 *     blocking: [ { code, message } ],   // RED — must not save
 *     warnings: [ { code, message } ]    // YELLOW — can save with override
 *   }
 */

/**
 * @param {Object} assignment { date, day, timeSlot, programme, semester, division,
 *                               courseCode, facultyId, roomNumber, excludeRowId }
 */
function validateAssignment(assignment) {
  const blocking = [];
  const warnings = [];

  const timetable = getAllRecords_(SHEETS.TIMETABLE).filter(function (row) {
    return row.RowID !== assignment.excludeRowId && row.Status !== 'Cancelled';
  });

  // Uses overlap, not exact-match, because a 2-hour lab block and a 1-hour theory
  // slot can partially overlap without having identical TimeSlot strings.
  const sameSlotRows = timetable.filter(function (row) {
    return normalizeDate_(row.Date) === assignment.date && slotsOverlap_(row.TimeSlot, assignment.timeSlot);
  });

  // 1. HOLIDAY CONFLICT
  const holiday = getAllRecords_(SHEETS.HOLIDAYS).find(function (h) { return normalizeDate_(h.Date) === assignment.date; });
  if (holiday && holiday.Type !== 'WorkingDay') {
    blocking.push({ code: 'HOLIDAY', message: assignment.date + ' is a holiday: ' + holiday.HolidayName });
  }

  // 2. FACULTY CONFLICT — already teaching elsewhere at this slot
  const facultyClash = sameSlotRows.find(function (row) { return row.FacultyID === assignment.facultyId; });
  if (facultyClash) {
    blocking.push({
      code: 'FACULTY_DOUBLE_BOOK',
      message: assignment.facultyId + ' is already teaching ' + facultyClash.CourseCode + ' at ' + assignment.timeSlot
    });
  }

  // 3. FACULTY LEAVE CONFLICT
  const onLeave = getAllRecords_(SHEETS.FACULTY_LEAVE).find(function (l) {
    return l.FacultyID === assignment.facultyId && normalizeDate_(l.Date) === assignment.date && l.Approved === 'Yes' &&
           slotsOverlap_(assignment.timeSlot, l.FromTime + '-' + l.ToTime);
  });
  if (onLeave) {
    blocking.push({ code: 'FACULTY_ON_LEAVE', message: assignment.facultyId + ' is on approved leave that day.' });
  }

  // 4. ROOM CONFLICT
  const roomClash = sameSlotRows.find(function (row) { return row.RoomNumber === assignment.roomNumber; });
  if (roomClash) {
    blocking.push({
      code: 'ROOM_DOUBLE_BOOK',
      message: assignment.roomNumber + ' is already booked for ' + roomClash.CourseCode + ' at ' + assignment.timeSlot
    });
  }

  // 5. ROOM STATUS / OWNERSHIP / CAPACITY / TYPE
  const room = getAllRecords_(SHEETS.CLASSROOMS).find(function (r) { return r.RoomNumber === assignment.roomNumber; });
  if (!room) {
    blocking.push({ code: 'ROOM_NOT_FOUND', message: 'Room ' + assignment.roomNumber + ' does not exist.' });
  } else {
    if (room.Programme && room.Programme !== assignment.programme) {
      blocking.push({ code: 'ROOM_WRONG_PROGRAMME', message: assignment.roomNumber + ' belongs to a different programme and is not shared.' });
    }
    if (room.CurrentStatus !== 'Available') {
      blocking.push({ code: 'ROOM_UNAVAILABLE', message: assignment.roomNumber + ' is marked ' + room.CurrentStatus + '.' });
    }
    const course = getAllRecords_(SHEETS.COURSES).find(function (c) { return c.CourseCode === assignment.courseCode; });
    if (course && course.RequiresLab === 'Yes' && room.Type !== 'Lab') {
      warnings.push({ code: 'LAB_ROOM_MISMATCH', message: assignment.courseCode + ' needs a Lab room; ' + assignment.roomNumber + ' is ' + room.Type + '.' });
    }
  }

  // 6. STUDENT / DIVISION CONFLICT — same batch, two things at once
  const studentClash = sameSlotRows.find(function (row) {
    return row.Programme === assignment.programme && row.Semester === assignment.semester &&
           row.Division === assignment.division;
  });
  if (studentClash) {
    blocking.push({
      code: 'STUDENT_DOUBLE_BOOK',
      message: assignment.division + ' (' + assignment.programme + ' ' + assignment.semester + ') already has ' +
                studentClash.CourseCode + ' at ' + assignment.timeSlot
    });
  }

  // 7. EVENT CONFLICT
  const eventClash = getAllRecords_(SHEETS.EVENTS).find(function (ev) {
    return normalizeDate_(ev.Date) === assignment.date && ev.Programme === assignment.programme &&
           slotsOverlap_(assignment.timeSlot, ev.StartTime + '-' + ev.EndTime);
  });
  if (eventClash) {
    const isHighPriority = String(eventClash.Priority).toLowerCase() === 'high';
    const bucket = isHighPriority ? blocking : warnings;
    bucket.push({
      code: 'EVENT_CONFLICT',
      message: 'Event "' + eventClash.EventName + '" is scheduled at ' + assignment.timeSlot + ' (priority: ' + eventClash.Priority + ')'
    });
  }

  // 8. FACULTY WORKING HOURS / PREFERRED SLOT (soft — warnings only)
  const faculty = getAllRecords_(SHEETS.FACULTY).find(function (f) { return f.FacultyID === assignment.facultyId; });
  if (faculty) {
    const slotStart = assignment.timeSlot.split('-')[0];
    if (slotStart < faculty.WorkingHoursStart || slotStart >= faculty.WorkingHoursEnd) {
      warnings.push({ code: 'OUTSIDE_WORKING_HOURS', message: assignment.facultyId + ' prefers to work ' + faculty.WorkingHoursStart + '-' + faculty.WorkingHoursEnd + '.' });
    }
    const dayCount = timetable.filter(function (row) {
      return row.FacultyID === assignment.facultyId && normalizeDate_(row.Date) === assignment.date;
    }).length;
    if (dayCount >= Number(faculty.MaxLecturesPerDay || 99)) {
      warnings.push({ code: 'MAX_LECTURES_PER_DAY', message: assignment.facultyId + ' already has ' + dayCount + ' lectures that day (max ' + faculty.MaxLecturesPerDay + ').' });
    }
    const weekCount = timetable.filter(function (row) {
      return row.FacultyID === assignment.facultyId && weekOf_(row.Date) === weekOf_(assignment.date);
    }).length;
    if (weekCount >= Number(faculty.MaxLecturesPerWeek || 999)) {
      warnings.push({ code: 'MAX_LECTURES_PER_WEEK', message: assignment.facultyId + ' has reached their weekly load (' + faculty.MaxLecturesPerWeek + ').' });
    }
    if (faculty.PreferredSlots && faculty.PreferredSlots.indexOf(assignment.timeSlot) === -1 && faculty.PreferredSlots.trim() !== '') {
      warnings.push({ code: 'NOT_PREFERRED_SLOT', message: assignment.timeSlot + ' is not among ' + assignment.facultyId + '\'s preferred slots.' });
    }
  }

  // 9. DUPLICATE COURSE for same division same day (avoid 2x same course same day)
  const duplicateCourseSameDay = timetable.find(function (row) {
    return normalizeDate_(row.Date) === assignment.date && row.CourseCode === assignment.courseCode &&
           row.Division === assignment.division;
  });
  if (duplicateCourseSameDay) {
    warnings.push({ code: 'DUPLICATE_COURSE_SAME_DAY', message: assignment.courseCode + ' is already scheduled for ' + assignment.division + ' that day.' });
  }

  const status = blocking.length ? 'RED' : (warnings.length ? 'YELLOW' : 'GREEN');
  return { status: status, blocking: blocking, warnings: warnings };
}

// ---------------------------------------------------------------------------
// HELPERS
// ---------------------------------------------------------------------------

/** '11:15-12:15' style ranges. Returns true if two ranges overlap at all. */
function slotsOverlap_(rangeA, rangeB) {
  const a = rangeA.split('-'), b = rangeB.split('-');
  if (a.length < 2 || b.length < 2) return false;
  return timeToMinutes_(a[0]) < timeToMinutes_(b[1]) && timeToMinutes_(b[0]) < timeToMinutes_(a[1]);
}

function timeToMinutes_(hhmm) {
  const parts = String(hhmm).trim().split(':');
  return Number(parts[0]) * 60 + Number(parts[1] || 0);
}

/** ISO year-week string, used to group "this week" for weekly load checks. */
function weekOf_(dateStr) {
  const d = new Date(dateStr);
  const onejan = new Date(d.getFullYear(), 0, 1);
  const week = Math.ceil((((d - onejan) / 86400000) + onejan.getDay() + 1) / 7);
  return d.getFullYear() + '-W' + week;
}
