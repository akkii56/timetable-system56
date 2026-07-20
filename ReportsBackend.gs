/**
 * ReportsBackend.gs
 * ----------
 * Aggregation only — no new data is stored here. Everything is derived live
 * from Timetable / Faculty / Courses / Classrooms / LectureRequests, so
 * reports can never drift out of sync with the actual schedule.
 */

/** Per-faculty: hours conducted, scheduled, cancelled, and utilization vs their stated max. */
function getFacultyWorkloadReport(token, programmeId) {
  const user = requireRole_(token, ['SuperAdmin', 'Coordinator']);
  requireProgrammeAccess_(user, programmeId);

  const faculty = getAllRecords_(SHEETS.FACULTY).filter(function (f) { return f.Programme === programmeId; });
  const timetable = getAllRecords_(SHEETS.TIMETABLE).filter(function (t) { return t.Programme === programmeId; });

  return faculty.map(function (f) {
    const rows = timetable.filter(function (t) { return t.FacultyID === f.FacultyID; });
    const hoursOf = function (status) {
      return rows.filter(function (r) { return r.Status === status; })
        .reduce(function (sum, r) { return sum + Number(r.DurationHours || 1); }, 0);
    };
    const conducted = hoursOf('Conducted');
    const activeHours = conducted + hoursOf('Published') + hoursOf('Draft');
    const maxWeekly = Number(f.MaxLecturesPerWeek || 0);

    return {
      facultyId: f.FacultyID, facultyName: f.FacultyName, department: f.Department,
      hoursConducted: conducted, hoursCancelled: hoursOf('Cancelled'),
      hoursScheduledActive: activeHours, maxLecturesPerWeek: maxWeekly,
      utilizationPct: maxWeekly ? Math.round((activeHours / maxWeekly) * 100) : 0
    };
  }).sort(function (a, b) { return b.hoursScheduledActive - a.hoursScheduledActive; });
}

/**
 * Per-room: how many active (non-cancelled) bookings it has vs a rough weekly
 * capacity estimate (teaching slots × working days). Approximate by design —
 * good enough to spot under- and over-used rooms at a glance.
 */
function getRoomUtilizationReport(token, programmeId) {
  const user = requireRole_(token, ['SuperAdmin', 'Coordinator']);
  requireProgrammeAccess_(user, programmeId);

  const rooms = getAllRecords_(SHEETS.CLASSROOMS).filter(function (r) { return !r.Programme || r.Programme === programmeId; });
  const timetable = getAllRecords_(SHEETS.TIMETABLE).filter(function (t) {
    return t.Programme === programmeId && t.Status !== 'Cancelled';
  });
  const weeklyCapacitySlots = TEACHING_SLOTS.length * WORKING_DAYS.length;

  return rooms.map(function (room) {
    const bookings = timetable.filter(function (t) { return t.RoomNumber === room.RoomNumber; });
    const hoursBooked = bookings.reduce(function (sum, r) { return sum + Number(r.DurationHours || 1); }, 0);
    return {
      roomNumber: room.RoomNumber, building: room.Building, type: room.Type, capacity: room.Capacity,
      status: room.CurrentStatus, bookingCount: bookings.length, hoursBooked: hoursBooked,
      utilizationPct: Math.min(100, Math.round((hoursBooked / weeklyCapacitySlots) * 100))
    };
  }).sort(function (a, b) { return b.utilizationPct - a.utilizationPct; });
}

/**
 * Re-runs validateAssignment() against every currently-active timetable row,
 * excluding itself, and reports any that come back RED. This catches drift —
 * e.g. a holiday or approved leave added AFTER a lecture was scheduled — that
 * wouldn't be caught at creation time since it didn't exist yet.
 */
function getConflictAuditReport(token, programmeId) {
  const user = requireRole_(token, ['SuperAdmin', 'Coordinator']);
  requireProgrammeAccess_(user, programmeId);

  const rows = getAllRecords_(SHEETS.TIMETABLE).filter(function (r) {
    return r.Programme === programmeId && (r.Status === 'Published' || r.Status === 'Draft');
  });

  const issues = [];
  rows.forEach(function (row) {
    const verdict = validateAssignment({
      date: normalizeDate_(row.Date), day: row.Day, timeSlot: row.TimeSlot, programme: row.Programme,
      semester: row.Semester, division: row.Division, courseCode: row.CourseCode,
      facultyId: row.FacultyID, roomNumber: row.RoomNumber, excludeRowId: row.RowID
    });
    if (verdict.status === 'RED') {
      issues.push({
        rowId: row.RowID, date: normalizeDate_(row.Date), timeSlot: row.TimeSlot, courseCode: row.CourseCode,
        facultyId: row.FacultyID, room: row.RoomNumber,
        reasons: verdict.blocking.map(function (b) { return b.message; })
      });
    }
  });

  const requests = getAllRecords_(SHEETS.LECTURE_REQUESTS);
  const facultyInProgramme = getAllRecords_(SHEETS.FACULTY)
    .filter(function (f) { return f.Programme === programmeId; }).map(function (f) { return f.FacultyID; });
  const programmeRequests = requests.filter(function (r) { return facultyInProgramme.indexOf(r.FacultyID) !== -1; });

  return {
    activeConflicts: issues,
    requestSummary: {
      pending: programmeRequests.filter(function (r) { return r.Status === 'Pending'; }).length,
      approved: programmeRequests.filter(function (r) { return r.Status === 'Approved'; }).length,
      rejected: programmeRequests.filter(function (r) { return r.Status === 'Rejected'; }).length
    }
  };
}
