/**
 * Faculty.gs
 * ----------
 * Assigning courses to faculty, with workload-aware validation, plus a
 * lightweight "suggest best-fit faculty" recommendation for a given course.
 */

/** Courses in a programme, with the currently assigned faculty's name resolved for display. */
function getCoursesForProgramme(token, programmeId) {
  const user = requireRole_(token, ['SuperAdmin', 'Coordinator']);
  requireProgrammeAccess_(user, programmeId);

  const facultyMap = {};
  getAllRecords_(SHEETS.FACULTY).forEach(function (f) { facultyMap[f.FacultyID] = f.FacultyName; });
  const programme = getAllRecords_(SHEETS.PROGRAMMES).find(function (p) { return p.ProgrammeID === programmeId; });
  const overrides = getAllRecords_(SHEETS.COURSE_SECTIONS);

  return getAllRecords_(SHEETS.COURSES)
    .filter(function (c) { return c.Programme === programmeId; })
    .map(function (c) {
      const sections = getSectionsForCourse_(c, programme);
      const hasOverrides = overrides.some(function (o) { return o.CourseCode === c.CourseCode; });
      return {
        courseCode: c.CourseCode, courseName: c.CourseName, credits: c.Credits,
        lectureHours: Number(c.LectureHoursPerWeek || 0), practicalHours: Number(c.PracticalHoursPerWeek || 0),
        requiresLab: c.RequiresLab, semester: c.Semester,
        facultyId: c.FacultyAssigned || '',
        facultyName: c.FacultyAssigned ? (facultyMap[c.FacultyAssigned] || c.FacultyAssigned) : '(Unassigned)',
        sections: sections, sectionCount: sections.length, hasSectionOverrides: hasOverrides,
        customSections: c.Sections || ''
      };
    });
}

/** Faculty in a programme, with their current weekly teaching load computed across ALL their sections. */
function getFacultyForProgramme(token, programmeId) {
  const user = requireRole_(token, ['SuperAdmin', 'Coordinator']);
  requireProgrammeAccess_(user, programmeId);

  const assignments = getEffectiveSectionAssignments_(programmeId);

  return getAllRecords_(SHEETS.FACULTY)
    .filter(function (f) { return f.Programme === programmeId; })
    .map(function (f) {
      const mine = assignments.filter(function (a) { return a.facultyId === f.FacultyID; });
      const load = mine.reduce(function (sum, a) { return sum + a.hours; }, 0);
      const distinctCourses = new Set(mine.map(function (a) { return a.courseCode; })).size;
      return {
        facultyId: f.FacultyID, facultyName: f.FacultyName, specialization: f.Specialization,
        maxLecturesPerWeek: Number(f.MaxLecturesPerWeek || 0), currentLoadHours: load,
        assignedCourseCount: distinctCourses, assignedSectionCount: mine.length,
        overloaded: load > Number(f.MaxLecturesPerWeek || 999)
      };
    });
}

/**
 * Sets the DEFAULT faculty for a course — used by any section that doesn't
 * have its own override (see assignFacultyToSection below). Hard-blocks a
 * cross-programme mismatch; soft-warns (but still allows) if it would push
 * the faculty member over their weekly max.
 */
function assignFacultyToCourse(token, courseCode, facultyId) {
  const user = requireRole_(token, ['SuperAdmin', 'Coordinator']);

  const course = getAllRecords_(SHEETS.COURSES).find(function (c) { return c.CourseCode === courseCode; });
  if (!course) throw new Error('Course not found.');
  requireProgrammeAccess_(user, course.Programme);

  const faculty = getAllRecords_(SHEETS.FACULTY).find(function (f) { return f.FacultyID === facultyId; });
  if (!faculty) throw new Error('Faculty not found.');
  if (faculty.Programme !== course.Programme) {
    throw new Error(faculty.FacultyName + ' belongs to a different programme than ' + courseCode + '.');
  }

  const programme = getAllRecords_(SHEETS.PROGRAMMES).find(function (p) { return p.ProgrammeID === course.Programme; });
  const overrides = getAllRecords_(SHEETS.COURSE_SECTIONS).filter(function (o) { return o.CourseCode === courseCode; });
  const sections = getSectionsForCourse_(course, programme);
  const sectionsFollowingDefault = sections.filter(function (s) { return !overrides.some(function (o) { return o.Section === s; }); });
  const hoursPerSection = Number(course.LectureHoursPerWeek || 0) + Number(course.PracticalHoursPerWeek || 0);
  const newHoursFromThisCourse = sectionsFollowingDefault.length * hoursPerSection;

  const allAssignments = getEffectiveSectionAssignments_(course.Programme);
  const currentLoadElsewhere = allAssignments
    .filter(function (a) { return a.facultyId === facultyId && a.courseCode !== courseCode; })
    .reduce(function (sum, a) { return sum + a.hours; }, 0);
  const projectedLoad = currentLoadElsewhere + newHoursFromThisCourse;
  const maxLoad = Number(faculty.MaxLecturesPerWeek || 999);

  updateRowById_(SHEETS.COURSES, 'CourseCode', courseCode, { FacultyAssigned: facultyId });
  logAudit_(user.email, 'ASSIGN_FACULTY_TO_COURSE', { courseCode: courseCode, facultyId: facultyId, projectedLoad: projectedLoad });

  return {
    success: true,
    projectedLoad: projectedLoad,
    warning: projectedLoad > maxLoad
      ? faculty.FacultyName + ' will be at ' + projectedLoad + ' hrs/week (across ' + sectionsFollowingDefault.length + ' section(s) of this course alone), above their stated max of ' + maxLoad + '.'
      : null
  };
}

function unassignFacultyFromCourse(token, courseCode) {
  const user = requireRole_(token, ['SuperAdmin', 'Coordinator']);
  const course = getAllRecords_(SHEETS.COURSES).find(function (c) { return c.CourseCode === courseCode; });
  if (!course) throw new Error('Course not found.');
  requireProgrammeAccess_(user, course.Programme);

  updateRowById_(SHEETS.COURSES, 'CourseCode', courseCode, { FacultyAssigned: '' });
  logAudit_(user.email, 'UNASSIGN_FACULTY', { courseCode: courseCode });
  return { success: true };
}

/**
 * Sets which sections a course actually runs as. Pass an empty string to fall
 * back to the programme's default divisions. Existing section-level faculty
 * overrides for sections no longer in the list are left in place but become
 * inert (harmless — they just won't match anything getSectionsForCourse_ returns).
 */
function updateCourseSections(token, courseCode, sectionsCsv) {
  const user = requireRole_(token, ['SuperAdmin', 'Coordinator']);
  const course = getAllRecords_(SHEETS.COURSES).find(function (c) { return c.CourseCode === courseCode; });
  if (!course) throw new Error('Course not found.');
  requireProgrammeAccess_(user, course.Programme);

  updateRowById_(SHEETS.COURSES, 'CourseCode', courseCode, { Sections: sectionsCsv || '' });
  logAudit_(user.email, 'UPDATE_COURSE_SECTIONS', { courseCode: courseCode, sections: sectionsCsv });
  return { success: true };
}

/** Every section of a course, with the faculty actually teaching it (override if set, else the course default). */
function getCourseSections(token, courseCode) {
  const user = requireRole_(token, ['SuperAdmin', 'Coordinator']);
  const course = getAllRecords_(SHEETS.COURSES).find(function (c) { return c.CourseCode === courseCode; });
  if (!course) throw new Error('Course not found.');
  requireProgrammeAccess_(user, course.Programme);

  const programme = getAllRecords_(SHEETS.PROGRAMMES).find(function (p) { return p.ProgrammeID === course.Programme; });
  const sections = getSectionsForCourse_(course, programme);
  const overrides = getAllRecords_(SHEETS.COURSE_SECTIONS).filter(function (o) { return o.CourseCode === courseCode; });
  const facultyMap = {};
  getAllRecords_(SHEETS.FACULTY).forEach(function (f) { facultyMap[f.FacultyID] = f.FacultyName; });

  return sections.map(function (section) {
    const override = overrides.find(function (o) { return o.Section === section; });
    const facultyId = override ? override.FacultyID : course.FacultyAssigned;
    return {
      section: section, facultyId: facultyId || '',
      facultyName: facultyId ? (facultyMap[facultyId] || facultyId) : '(Unassigned)',
      isOverride: !!override
    };
  });
}

/**
 * Assigns a specific faculty member to ONE section of a course — this is what
 * lets Section A and Section B of the same course have different teachers.
 * Same hard-block / soft-warn rules as assignFacultyToCourse.
 */
function assignFacultyToSection(token, courseCode, section, facultyId) {
  const user = requireRole_(token, ['SuperAdmin', 'Coordinator']);
  const course = getAllRecords_(SHEETS.COURSES).find(function (c) { return c.CourseCode === courseCode; });
  if (!course) throw new Error('Course not found.');
  requireProgrammeAccess_(user, course.Programme);

  const faculty = getAllRecords_(SHEETS.FACULTY).find(function (f) { return f.FacultyID === facultyId; });
  if (!faculty) throw new Error('Faculty not found.');
  if (faculty.Programme !== course.Programme) {
    throw new Error(faculty.FacultyName + ' belongs to a different programme than ' + courseCode + '.');
  }

  const hoursForThisSection = Number(course.LectureHoursPerWeek || 0) + Number(course.PracticalHoursPerWeek || 0);
  const allAssignments = getEffectiveSectionAssignments_(course.Programme);
  const currentLoadElsewhere = allAssignments
    .filter(function (a) { return a.facultyId === facultyId && !(a.courseCode === courseCode && a.section === section); })
    .reduce(function (sum, a) { return sum + a.hours; }, 0);
  const projectedLoad = currentLoadElsewhere + hoursForThisSection;
  const maxLoad = Number(faculty.MaxLecturesPerWeek || 999);

  upsertCourseSection_(courseCode, section, facultyId);
  logAudit_(user.email, 'ASSIGN_FACULTY_TO_SECTION', { courseCode: courseCode, section: section, facultyId: facultyId, projectedLoad: projectedLoad });

  return {
    success: true,
    projectedLoad: projectedLoad,
    warning: projectedLoad > maxLoad
      ? faculty.FacultyName + ' will be at ' + projectedLoad + ' hrs/week, above their stated max of ' + maxLoad + '.'
      : null
  };
}

/** Removes a section's override so it falls back to following the course's default faculty. */
function unassignFacultyFromSection(token, courseCode, section) {
  const user = requireRole_(token, ['SuperAdmin', 'Coordinator']);
  const course = getAllRecords_(SHEETS.COURSES).find(function (c) { return c.CourseCode === courseCode; });
  if (!course) throw new Error('Course not found.');
  requireProgrammeAccess_(user, course.Programme);

  deleteCourseSectionOverride_(courseCode, section);
  logAudit_(user.email, 'UNASSIGN_FACULTY_FROM_SECTION', { courseCode: courseCode, section: section });
  return { success: true };
}

/**
 * Ranks faculty in the course's programme as candidates for that course:
 * lower current load scores higher, a specialization keyword match scores
 * higher, and anyone already at/over their weekly max is effectively
 * disqualified (but still shown, at the bottom, so a coordinator can
 * override if genuinely necessary).
 */
function suggestFacultyForCourse(token, courseCode) {
  const user = requireRole_(token, ['SuperAdmin', 'Coordinator']);
  const course = getAllRecords_(SHEETS.COURSES).find(function (c) { return c.CourseCode === courseCode; });
  if (!course) throw new Error('Course not found.');
  requireProgrammeAccess_(user, course.Programme);

  const assignments = getEffectiveSectionAssignments_(course.Programme);
  const faculty = getAllRecords_(SHEETS.FACULTY).filter(function (f) { return f.Programme === course.Programme; });

  const ranked = faculty.map(function (f) {
    const load = assignments.filter(function (a) { return a.facultyId === f.FacultyID; }).reduce(function (s, a) { return s + a.hours; }, 0);
    const maxLoad = Number(f.MaxLecturesPerWeek || 999);
    const remaining = maxLoad - load;
    const specMatch = f.Specialization && courseKeywordMatch_(course.CourseName, f.Specialization);

    let score = 50 - load * 3;
    if (specMatch) score += 25;
    if (remaining <= 0) score -= 100; // still returned, just pushed to the bottom

    return {
      facultyId: f.FacultyID, facultyName: f.FacultyName, specialization: f.Specialization,
      currentLoadHours: load, maxLecturesPerWeek: maxLoad, specializationMatch: !!specMatch,
      wouldExceedMax: remaining <= 0, score: score
    };
  });

  ranked.sort(function (a, b) { return b.score - a.score; });
  return ranked.slice(0, 5);
}

/**
 * For a specific lecture (usually one just approved for cancellation), finds
 * faculty in the same programme who are actually free at that exact date/slot
 * — this calls the real conflict engine per candidate, so "available" here
 * means genuinely available, not just "not overloaded on paper."
 */
function suggestSubstituteFaculty(token, timetableRowId) {
  const user = requireRole_(token, ['SuperAdmin', 'Coordinator']);
  const row = getAllRecords_(SHEETS.TIMETABLE).find(function (r) { return r.RowID === timetableRowId; });
  if (!row) throw new Error('Lecture not found.');
  requireProgrammeAccess_(user, row.Programme);

  const course = getAllRecords_(SHEETS.COURSES).find(function (c) { return c.CourseCode === row.CourseCode; });
  const candidateFaculty = getAllRecords_(SHEETS.FACULTY)
    .filter(function (f) { return f.Programme === row.Programme && f.FacultyID !== row.FacultyID; });
  const assignments = getEffectiveSectionAssignments_(row.Programme);

  const results = candidateFaculty.map(function (f) {
    const verdict = validateAssignment({
      date: normalizeDate_(row.Date), day: row.Day, timeSlot: row.TimeSlot, programme: row.Programme,
      semester: row.Semester, division: row.Division, courseCode: row.CourseCode,
      facultyId: f.FacultyID, roomNumber: row.RoomNumber, excludeRowId: timetableRowId
    });
    const load = assignments.filter(function (a) { return a.facultyId === f.FacultyID; }).reduce(function (s, a) { return s + a.hours; }, 0);
    const specMatch = course && courseKeywordMatch_(course.CourseName, f.Specialization);

    return {
      facultyId: f.FacultyID, facultyName: f.FacultyName, specialization: f.Specialization,
      currentLoadHours: load, available: verdict.status !== 'RED',
      status: verdict.status, blockingReasons: verdict.blocking.map(function (b) { return b.message; }),
      specializationMatch: !!specMatch
    };
  });

  // Genuinely available candidates first (best fit within that group), unavailable ones after for transparency.
  results.sort(function (a, b) {
    if (a.available !== b.available) return a.available ? -1 : 1;
    const scoreA = (a.specializationMatch ? 20 : 0) - a.currentLoadHours;
    const scoreB = (b.specializationMatch ? 20 : 0) - b.currentLoadHours;
    return scoreB - scoreA;
  });

  return results.slice(0, 6);
}

// ---------------------------------------------------------------------------
// HELPERS
// ---------------------------------------------------------------------------

/** Very lightweight keyword overlap — good enough as a nudge, not a real NLP match. */
function courseKeywordMatch_(courseName, specialization) {
  if (!courseName || !specialization) return false;
  const specWord = String(specialization).toLowerCase().split(' ')[0];
  return String(courseName).toLowerCase().indexOf(specWord) !== -1;
}

/**
 * For the programme picker in Courses.html and Calendar.html.
 * Coordinators see only their own programme. Faculty also see only their
 * own — resolved via their Faculty record, since a Faculty user's session
 * linkedId is their FacultyID, not a ProgrammeID (unlike Coordinator, where
 * linkedId IS the ProgrammeID directly).
 */
function listProgrammes(token) {
  const user = requireRole_(token, ['SuperAdmin', 'Coordinator', 'Faculty']);
  let programmes = getAllRecords_(SHEETS.PROGRAMMES);

  if (user.role === 'Coordinator') {
    programmes = programmes.filter(function (p) { return p.ProgrammeID === user.linkedId; });
  } else if (user.role === 'Faculty') {
    const faculty = getAllRecords_(SHEETS.FACULTY).find(function (f) { return f.FacultyID === user.linkedId; });
    programmes = faculty ? programmes.filter(function (p) { return p.ProgrammeID === faculty.Programme; }) : [];
  }

  return programmes.map(function (p) { return { programmeId: p.ProgrammeID, programmeName: p.ProgrammeName }; });
}
