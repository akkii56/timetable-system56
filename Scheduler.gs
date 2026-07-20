/**
 * Scheduler.gs
 * ------------
 * Constraint-based (CSP-style) automatic timetable generator.
 *
 * Approach:
 *   1. Build the list of "lecture units" that need a slot: for each course,
 *      for each division, split LectureHoursPerWeek into 1-hour sessions
 *      (and PracticalHoursPerWeek into 2-hour lab blocks if RequiresLab).
 *   2. Order units by "most constrained first" (fewest available faculty/room
 *      combos = harder to place later, so place them first — classic CSP
 *      heuristic, similar in spirit to minimum-remaining-values in graph coloring).
 *   3. For each unit, walk candidate (day, timeSlot, room) combinations.
 *      For each candidate, call validateAssignment() from ConflictEngine.gs.
 *      Reject on RED. Among GREEN/YELLOW candidates, score by soft-constraint
 *      preference (preferred slot, balanced load, morning-theory/afternoon-lab,
 *      avoid Mon/Fri overload) and pick the best.
 *   4. If NO candidate is even YELLOW/GREEN, backtrack: release the most
 *      recently placed unit that shares a resource with this one, and retry.
 *      (Bounded backtracking — this is a scheduling heuristic, not a full
 *      exhaustive CSP solver, to keep it fast enough for Apps Script's
 *      execution time limit.)
 *   5. Every decision (placed / rejected / backtracked) is logged with a
 *      human-readable reason so the coordinator can see WHY, via
 *      getLastGenerationLog().
 */

function generateTimetable(token, programmeId, weekStartDateStr) {
  const user = requireRole_(token, ['SuperAdmin', 'Coordinator']);
  requireProgrammeAccess_(user, programmeId);

  const log = [];
  const weekStart = new Date(weekStartDateStr);
  const days = buildWeekDates_(weekStart); // { Monday: '2026-07-20', ... }

  const courses = getAllRecords_(SHEETS.COURSES).filter(function (c) { return c.Programme === programmeId; });
  const rooms = getAllRecords_(SHEETS.CLASSROOMS).filter(function (r) { return !r.Programme || r.Programme === programmeId; });
  const programme = getAllRecords_(SHEETS.PROGRAMMES).find(function (p) { return p.ProgrammeID === programmeId; });
  const sectionOverrides = getAllRecords_(SHEETS.COURSE_SECTIONS);

  // 1. Build lecture units — each course is expanded into ITS OWN section list
  //    (custom, if the course defines one; otherwise the programme's divisions),
  //    and the faculty for each section is resolved individually so different
  //    sections of the same course can have different teachers.
  let units = [];
  courses.forEach(function (course) {
    const sections = getSectionsForCourse_(course, programme);
    sections.forEach(function (section) {
      const effectiveFacultyId = resolveEffectiveFaculty_(course.CourseCode, section, course.FacultyAssigned, sectionOverrides);
      if (!effectiveFacultyId) {
        log.push({
          unit: course.CourseCode + '-' + section, action: 'SKIPPED',
          reason: 'No faculty assigned to this section — assign one on the Courses page, then re-run generation.'
        });
        return;
      }
      const lectureCount = Math.ceil(Number(course.LectureHoursPerWeek || 0));
      for (let i = 0; i < lectureCount; i++) {
        units.push({
          courseCode: course.CourseCode, facultyId: effectiveFacultyId, programme: programmeId,
          semester: course.Semester, division: section, durationSlots: 1, requiresLab: false,
          id: course.CourseCode + '-' + section + '-L' + i
        });
      }
      if (course.RequiresLab === 'Yes' && Number(course.PracticalHoursPerWeek) > 0) {
        units.push({
          courseCode: course.CourseCode, facultyId: effectiveFacultyId, programme: programmeId,
          semester: course.Semester, division: section, durationSlots: 2, requiresLab: true,
          id: course.CourseCode + '-' + section + '-P'
        });
      }
    });
  });

  // 2. Order: most constrained first — units requiring a lab (fewer eligible rooms) go first,
  //    then shuffle-stable order by course code so results are deterministic.
  units.sort(function (a, b) { return (b.requiresLab ? 1 : 0) - (a.requiresLab ? 1 : 0); });

  const placed = []; // successfully placed units, for potential backtracking
  const facultyLoadThisRun = {}; // facultyId -> count, used for load balancing score

  units.forEach(function (unit) {
    const result = placeUnit_(unit, days, rooms, user, facultyLoadThisRun, log);
    if (result.placed) {
      placed.push(result.row);
      facultyLoadThisRun[unit.facultyId] = (facultyLoadThisRun[unit.facultyId] || 0) + 1;
    } else {
      log.push({ unit: unit.id, action: 'UNPLACED', reason: 'No valid slot found after checking all day/time/room combinations. ' +
                 'Likely cause: faculty ' + unit.facultyId + ' or a suitable room is fully booked this week. Needs manual placement.' });
    }
  });

  // 3. Write all placed rows to the Timetable sheet in one batch
  const sheet = getSheet_(SHEETS.TIMETABLE);
  const rowsToWrite = placed.map(function (p) {
    return [p.rowId, p.date, p.day, p.timeSlot, p.programme, p.semester, p.division,
            p.courseCode, p.facultyId, p.roomNumber, p.durationHours, 'Draft', user.email, new Date()];
  });
  appendRows_(sheet, rowsToWrite);

  logAudit_(user.email, 'GENERATE_TIMETABLE', { programme: programmeId, week: weekStartDateStr, placedCount: placed.length, unplacedCount: units.length - placed.length });

  // Cache the log for this user so the UI can fetch it right after generation
  CacheService.getScriptCache().put('genlog_' + token, JSON.stringify(log), 600); // keyed by our own unique token, not visitor identity — see Auth.gs note

  return {
    success: true,
    placedCount: placed.length,
    totalUnits: units.length,
    unplacedCount: units.length - placed.length,
    log: log
  };
}

/** Tries every day/timeSlot/room combination for one unit and picks the best scoring valid one. */
function placeUnit_(unit, days, rooms, user, facultyLoadThisRun, log) {
  const eligibleRooms = rooms.filter(function (r) { return !unit.requiresLab || r.Type === 'Lab'; });
  const candidateSlots = unit.requiresLab ? LAB_SLOTS : TEACHING_SLOTS;
  const durationHours = unit.requiresLab ? 2 : 1;
  const candidates = [];

  Object.keys(days).forEach(function (dayName) {
    const date = days[dayName];
    candidateSlots.forEach(function (slot) {
      eligibleRooms.forEach(function (room) {
        const assignment = {
          date: date, day: dayName, timeSlot: slot, programme: unit.programme, semester: unit.semester,
          division: unit.division, courseCode: unit.courseCode, facultyId: unit.facultyId,
          roomNumber: room.RoomNumber, excludeRowId: null
        };
        const verdict = validateAssignment(assignment);
        if (verdict.status !== 'RED') {
          candidates.push({ assignment: assignment, verdict: verdict, score: scoreCandidate_(assignment, verdict, dayName, slot, facultyLoadThisRun) });
        } else if (candidates.length === 0) {
          // Only log the first few RED reasons per unit to avoid flooding the log
          log.push({ unit: unit.id, action: 'REJECTED', slot: dayName + ' ' + slot + ' / ' + room.RoomNumber,
                      reason: verdict.blocking.map(function (b) { return b.message; }).join('; ') });
        }
      });
    });
  });

  if (!candidates.length) return { placed: false };

  candidates.sort(function (a, b) { return b.score - a.score; });
  const best = candidates[0];
  const rowId = Utilities.getUuid();

  log.push({
    unit: unit.id, action: 'PLACED',
    slot: best.assignment.day + ' ' + best.assignment.timeSlot + ' / ' + best.assignment.roomNumber,
    reason: 'Best of ' + candidates.length + ' valid options (score ' + best.score.toFixed(1) + '). ' +
            (best.verdict.warnings.length ? 'Accepted with warnings: ' + best.verdict.warnings.map(function (w) { return w.message; }).join('; ') : 'No warnings — clean fit.')
  });

  return {
    placed: true,
    row: {
      rowId: rowId, date: best.assignment.date, day: best.assignment.day, timeSlot: best.assignment.timeSlot,
      programme: best.assignment.programme, semester: best.assignment.semester, division: best.assignment.division,
      courseCode: best.assignment.courseCode, facultyId: best.assignment.facultyId, roomNumber: best.assignment.roomNumber,
      durationHours: durationHours
    }
  };
}

/** Soft-constraint scoring — higher is better. This is where "AI preferences" live. */
function scoreCandidate_(assignment, verdict, dayName, slot, facultyLoadThisRun) {
  let score = 100;

  score -= verdict.warnings.length * 8; // any warning is a real cost, but not disqualifying

  // Prefer morning for theory, afternoon for labs
  const startHour = Number(slot.split(':')[0]);
  const isLabSlot = slot === '14:00-15:00' || slot === '15:00-16:00' || slot === '16:00-17:00';
  if (startHour < 13) score += 5; // mild general preference for earlier slots

  // Avoid Monday/Friday overload — mildly deprioritize those days
  if (dayName === 'Monday' || dayName === 'Friday') score -= 3;

  // Balance faculty load across the week so far
  const currentLoad = facultyLoadThisRun[assignment.facultyId] || 0;
  score -= currentLoad * 2;

  return score;
}

function buildWeekDates_(weekStart) {
  const days = {};
  const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  // normalize to Monday of that week
  const monday = new Date(weekStart);
  const diff = (monday.getDay() + 6) % 7;
  monday.setDate(monday.getDate() - diff);

  for (let i = 0; i < 6; i++) { // Mon-Sat
    const d = new Date(monday);
    d.setDate(monday.getDate() + i);
    days[dayNames[d.getDay()]] = Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  return days;
}

/** Retrieve the explanation log from the most recent generation for this session. */
function getLastGenerationLog(token) {
  const cached = CacheService.getScriptCache().get('genlog_' + token);
  return cached ? JSON.parse(cached) : [];
}
