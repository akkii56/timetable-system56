/**
 * Database.gs
 * -----------
 * Defines the Google Sheets "database" for the Timetable Management System,
 * plus generic CRUD helpers and a sample-data generator.
 *
 * Run setupDatabase() ONCE from the Apps Script editor (select the function
 * in the dropdown, click Run) after binding this script to a Google Sheet.
 * It will create every sheet + header row, and optionally seed sample data.
 */

// ---------------------------------------------------------------------------
// SHEET NAMES & SCHEMAS
// ---------------------------------------------------------------------------

const SHEETS = {
  PROGRAMMES: 'Programmes',
  FACULTY: 'Faculty',
  COURSES: 'Courses',
  COURSE_SECTIONS: 'CourseSections',
  CLASSROOMS: 'Classrooms',
  TIMETABLE: 'Timetable',
  FACULTY_LEAVE: 'FacultyLeave',
  LECTURE_REQUESTS: 'LectureRequests',
  EVENTS: 'Events',
  HOLIDAYS: 'HolidayCalendar',
  ACADEMIC_CALENDAR: 'AcademicCalendar',
  USERS: 'Users',
  AUDIT_LOG: 'AuditLog'
};

// Column headers for every sheet, in order. Row 1 of each sheet.
const SCHEMA = {
  Programmes: ['ProgrammeID', 'ProgrammeName', 'Coordinator', 'CoordinatorEmail', 'Semester', 'Division'],

  Faculty: ['FacultyID', 'FacultyName', 'Email', 'Programme', 'Department', 'Designation',
            'WorkingHoursStart', 'WorkingHoursEnd', 'MaxLecturesPerDay', 'MaxLecturesPerWeek',
            'UnavailableSlots', 'PreferredSlots', 'Specialization'],

  Courses: ['CourseCode', 'CourseName', 'Credits', 'LectureHoursPerWeek', 'PracticalHoursPerWeek',
            'FacultyAssigned', 'Programme', 'Semester', 'RequiresLab', 'Sections'],
  // Sections: comma-separated custom section list for THIS course, e.g. "Section A, Section B, Section C".
  // Leave blank to just use the programme's Division list (backward compatible / default behaviour).
  // FacultyAssigned is the default faculty for any section that doesn't have its own override below.

  // Per-course, per-section faculty override — lets different sections of the
  // SAME course (e.g. Section A vs Section B) be taught by different faculty.
  // A course with no rows here just uses Courses.FacultyAssigned for every section.
  CourseSections: ['CourseCode', 'Section', 'FacultyID'],

  Classrooms: ['RoomNumber', 'Building', 'Capacity', 'Type', 'ProjectorAvailable', 'SmartBoard', 'CurrentStatus', 'Programme'],
  // Programme: which programme owns this room. Leave BLANK for a shared room
  // (auditorium, common lab, etc.) — a blank Programme is treated as
  // available to every programme everywhere this field is checked.

  Timetable: ['RowID', 'Date', 'Day', 'TimeSlot', 'Programme', 'Semester', 'Division',
              'CourseCode', 'FacultyID', 'RoomNumber', 'DurationHours', 'Status', 'CreatedBy', 'Timestamp'],
  // Status values: Draft, Published, PendingApproval, Cancelled, Conducted

  FacultyLeave: ['FacultyID', 'Date', 'FromTime', 'ToTime', 'Reason', 'Approved'],

  // A Faculty member's request to skip a specific scheduled lecture. Needs
  // Coordinator/SuperAdmin approval before the lecture is actually cancelled.
  LectureRequests: ['RequestID', 'TimetableRowID', 'FacultyID', 'CourseCode', 'Date', 'TimeSlot',
                     'Reason', 'Status', 'RequestedAt', 'DecidedBy', 'DecidedAt', 'Comments'],
  // Status values: Pending, Approved, Rejected

  Events: ['EventName', 'Programme', 'Date', 'StartTime', 'EndTime', 'Venue',
           'FacultyInvolved', 'StudentBatch', 'Priority'],

  HolidayCalendar: ['Date', 'HolidayName', 'Type'], // Type: Public / Academic / Festival / WorkingDay

  AcademicCalendar: ['Programme', 'SemesterStart', 'SemesterEnd', 'TeachingDays', 'ExamDays', 'Breaks'],

  Users: ['Email', 'PasswordHash', 'Role', 'LinkedID', 'Name'], // Role: SuperAdmin / Coordinator / Faculty

  AuditLog: ['Timestamp', 'User', 'Action', 'Details']
};

const TIME_SLOTS = [
  '09:00-10:00', '10:00-11:00', '11:00-11:15', // 11:00-11:15 = short break, skipped by scheduler
  '11:15-12:15', '12:15-13:15', '13:15-14:00', // 13:15-14:00 = lunch, skipped
  '14:00-15:00', '15:00-16:00', '16:00-17:00'
];
const TEACHING_SLOTS = ['09:00-10:00', '10:00-11:00', '11:15-12:15', '12:15-13:15',
                          '14:00-15:00', '15:00-16:00', '16:00-17:00'];
// 2-hour contiguous blocks for lab/practical sessions, so a lab actually reserves
// a full 2-hour window (faculty/room/student) instead of colliding with the 1-hour grid.
const LAB_SLOTS = ['09:00-11:00', '11:15-13:15', '14:00-16:00', '15:00-17:00'];
const WORKING_DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// ---------------------------------------------------------------------------
// SETUP
// ---------------------------------------------------------------------------

/**
 * Creates every sheet with headers if it doesn't already exist.
 * Safe to re-run; it will NOT wipe existing data in sheets that already exist.
 */
function setupDatabase() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  Object.keys(SCHEMA).forEach(function (sheetName) {
    let sheet = ss.getSheetByName(sheetName);
    if (!sheet) {
      sheet = ss.insertSheet(sheetName);
    }
    if (sheet.getLastRow() === 0) {
      const headers = SCHEMA[sheetName];
      sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
      sheet.setFrozenRows(1);
      sheet.getRange(1, 1, 1, headers.length).setFontWeight('bold').setBackground('#1a3c34').setFontColor('#ffffff');
    }
  });

  // Remove the default "Sheet1" if it's empty and unused
  const def = ss.getSheetByName('Sheet1');
  if (def && def.getLastRow() === 0 && ss.getSheets().length > 1) {
    ss.deleteSheet(def);
  }

  Logger.log('Database schema created. Run seedSampleData() next to populate sample records, ' +
             'or seedSuperAdmin() to create your first login.');
}

/**
 * Creates one Super Admin user so you can log in for the first time.
 * CHANGE THE EMAIL/PASSWORD before deploying.
 */
function seedSuperAdmin() {
  const sheet = getSheet_(SHEETS.USERS);
  appendRow_(sheet, ['admin@example.edu', hashPassword_('ChangeMe123!'), 'SuperAdmin', 'ADMIN-001', 'Super Admin']);
  Logger.log('Super Admin created: admin@example.edu / ChangeMe123!  (change this immediately)');
}

/**
 * Generates sample data matching the spec: 3 programmes, 20 faculty / 20 courses /
 * 10 classrooms EACH (60 faculty, 60 courses, 30 classrooms total).
 * Also creates one Coordinator login per programme and one Faculty login per faculty member.
 */
function seedSampleData() {
  const programmes = [
    { id: 'PROG-A', name: 'BBA', coordinator: 'Coordinator A', email: 'coord.a@example.edu' },
    { id: 'PROG-B', name: 'MBA', coordinator: 'Coordinator B', email: 'coord.b@example.edu' },
    { id: 'PROG-C', name: 'BCom', coordinator: 'Coordinator C', email: 'coord.c@example.edu' }
  ];

  const progSheet = getSheet_(SHEETS.PROGRAMMES);
  const facSheet = getSheet_(SHEETS.FACULTY);
  const courseSheet = getSheet_(SHEETS.COURSES);
  const roomSheet = getSheet_(SHEETS.CLASSROOMS);
  const userSheet = getSheet_(SHEETS.USERS);

  const progRows = [], facRows = [], courseRows = [], userRows = [];
  const roomRows = []; // rooms are shared infra, not per-programme, but we seed 10 per programme as requested

  programmes.forEach(function (p, pIndex) {
    progRows.push([p.id, p.name, p.coordinator, p.email, 'Sem ' + (pIndex + 1), 'Div A, Div B']);
    userRows.push([p.email, hashPassword_('Coord123!'), 'Coordinator', p.id, p.coordinator]);

    for (let i = 1; i <= 20; i++) {
      const facId = p.id + '-FAC-' + i;
      const email = p.id.toLowerCase() + '.faculty' + i + '@example.edu';
      facRows.push([
        facId, 'Faculty ' + i + ' (' + p.name + ')', email, p.id,
        'Department of ' + p.name, (i % 3 === 0 ? 'Professor' : i % 2 === 0 ? 'Associate Professor' : 'Assistant Professor'),
        '09:00', '17:00', 4, 18, '', '', 'Specialization ' + ((i % 5) + 1)
      ]);
      userRows.push([email, hashPassword_('Faculty123!'), 'Faculty', facId, 'Faculty ' + i + ' (' + p.name + ')']);
    }

    for (let i = 1; i <= 20; i++) {
      courseRows.push([
        p.id + '-C' + (100 + i), p.name + ' Course ' + i, 4,
        3, (i % 4 === 0 ? 2 : 0), p.id + '-FAC-' + (((i - 1) % 20) + 1),
        p.id, 'Sem ' + (pIndex + 1), (i % 4 === 0 ? 'Yes' : 'No'),
        (i % 6 === 0 ? 'Section A, Section B, Section C' : '') // demo: every 6th course splits into 3 sections
      ]);
    }

    for (let i = 1; i <= 10; i++) {
      roomRows.push([
        p.id + '-R' + (100 + i), 'Building ' + (pIndex + 1), (i % 3 === 0 ? 30 : 60),
        (i % 4 === 0 ? 'Lab' : i % 5 === 0 ? 'Seminar Hall' : 'Lecture'),
        (i % 2 === 0 ? 'Yes' : 'No'), (i % 3 === 0 ? 'Yes' : 'No'), 'Available',
        (i === 10 ? '' : p.id) // demo: room #10 in each block is left blank -> shared across all programmes
      ]);
    }
  });

  appendRows_(progSheet, progRows);
  appendRows_(facSheet, facRows);
  appendRows_(courseSheet, courseRows);
  appendRows_(roomSheet, roomRows);
  appendRows_(userSheet, userRows);

  Logger.log('Seeded ' + progRows.length + ' programmes, ' + facRows.length + ' faculty, ' +
             courseRows.length + ' courses, ' + roomRows.length + ' classrooms, ' +
             userRows.length + ' user logins (default passwords: Coord123! / Faculty123!).');
}

// ---------------------------------------------------------------------------
// GENERIC CRUD HELPERS
// ---------------------------------------------------------------------------

function getSheet_(name) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!sheet) throw new Error('Sheet not found: ' + name + '. Run setupDatabase() first.');
  return sheet;
}

/** Returns all rows as an array of objects keyed by header name. */
function getAllRecords_(sheetName) {
  const sheet = getSheet_(sheetName);
  const values = sheet.getDataRange().getValues();
  if (values.length < 2) return [];
  const headers = values[0];
  const records = [];
  for (let r = 1; r < values.length; r++) {
    const row = values[r];
    if (row.join('') === '') continue; // skip blank rows
    const obj = {};
    headers.forEach(function (h, i) { obj[h] = row[i]; });
    obj._rowIndex = r + 1; // 1-based sheet row, for updates
    records.push(obj);
  }
  return records;
}

function appendRow_(sheet, rowArray) {
  sheet.appendRow(rowArray);
}

function appendRows_(sheet, rowsArray) {
  if (!rowsArray.length) return;
  const startRow = sheet.getLastRow() + 1;
  sheet.getRange(startRow, 1, rowsArray.length, rowsArray[0].length).setValues(rowsArray);
}

function updateRowById_(sheetName, idColumn, idValue, updates) {
  const sheet = getSheet_(sheetName);
  const data = sheet.getDataRange().getValues();
  const headers = data[0];
  const idColIndex = headers.indexOf(idColumn);
  if (idColIndex === -1) throw new Error('Column not found: ' + idColumn);

  for (let r = 1; r < data.length; r++) {
    if (data[r][idColIndex] === idValue) {
      Object.keys(updates).forEach(function (key) {
        const colIndex = headers.indexOf(key);
        if (colIndex !== -1) {
          sheet.getRange(r + 1, colIndex + 1).setValue(updates[key]);
        }
      });
      return true;
    }
  }
  return false;
}

function logAudit_(user, action, details) {
  const sheet = getSheet_(SHEETS.AUDIT_LOG);
  appendRow_(sheet, [new Date(), user, action, JSON.stringify(details)]);
}

// ---------------------------------------------------------------------------
// COURSE SECTIONS
// ---------------------------------------------------------------------------

/**
 * Returns the list of section labels a course actually runs as. If the course
 * has its own Sections list set, use that; otherwise fall back to the
 * programme's Division list, so existing courses behave exactly as before.
 */
function getSectionsForCourse_(course, programme) {
  if (course.Sections && String(course.Sections).trim() !== '') {
    const custom = String(course.Sections).split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    if (custom.length) return custom; // only use it if parsing actually produced something usable
  }
  return programme ? String(programme.Division).split(',').map(function (d) { return d.trim(); }).filter(Boolean) : ['Div A'];
}

/** Resolves the faculty actually teaching a given (course, section) pair — override first, then the course default. */
function resolveEffectiveFaculty_(courseCode, section, defaultFacultyId, sectionOverrides) {
  const override = sectionOverrides.find(function (o) { return o.CourseCode === courseCode && o.Section === section; });
  return override ? override.FacultyID : defaultFacultyId;
}

/** Creates or updates the (CourseCode, Section) -> FacultyID row. CourseSections has no single unique-ID column, so this scans directly. */
function upsertCourseSection_(courseCode, section, facultyId) {
  const sheet = getSheet_(SHEETS.COURSE_SECTIONS);
  const data = sheet.getDataRange().getValues();
  const headers = data[0];
  const codeCol = headers.indexOf('CourseCode'), sectionCol = headers.indexOf('Section'), facCol = headers.indexOf('FacultyID');

  for (let r = 1; r < data.length; r++) {
    if (data[r][codeCol] === courseCode && data[r][sectionCol] === section) {
      sheet.getRange(r + 1, facCol + 1).setValue(facultyId);
      return;
    }
  }
  appendRow_(sheet, [courseCode, section, facultyId]);
}

function deleteCourseSectionOverride_(courseCode, section) {
  const sheet = getSheet_(SHEETS.COURSE_SECTIONS);
  const data = sheet.getDataRange().getValues();
  const headers = data[0];
  const codeCol = headers.indexOf('CourseCode'), sectionCol = headers.indexOf('Section');

  for (let r = data.length - 1; r >= 1; r--) {
    if (data[r][codeCol] === courseCode && data[r][sectionCol] === section) {
      sheet.deleteRow(r + 1);
      return;
    }
  }
}

/**
 * Generic delete for sheets with no single unique-ID column (Holidays, Events).
 * matchers is {ColumnName: valueToMatch}; any column whose name contains
 * 'Date' is compared via normalizeDate_ so it works regardless of how Sheets
 * happened to store that cell. Deletes the first matching row found.
 */
function deleteRowMatching_(sheetName, matchers) {
  const sheet = getSheet_(sheetName);
  const data = sheet.getDataRange().getValues();
  const headers = data[0];

  for (let r = data.length - 1; r >= 1; r--) {
    let matchesAll = true;
    for (const col in matchers) {
      const colIndex = headers.indexOf(col);
      if (colIndex === -1) { matchesAll = false; break; }
      let cellVal = data[r][colIndex];
      if (col.indexOf('Date') !== -1) cellVal = normalizeDate_(cellVal);
      if (String(cellVal) !== String(matchers[col])) { matchesAll = false; break; }
    }
    if (matchesAll) { sheet.deleteRow(r + 1); return true; }
  }
  return false;
}

/**
 * Every (course, section, effectiveFacultyId, hoursForThatSection) in a programme.
 * A course taught to 3 sections by the same faculty counts as 3x that course's
 * hours for them — each section is a genuinely separate class needing its own slot.
 */
function getEffectiveSectionAssignments_(programmeId) {
  const courses = getAllRecords_(SHEETS.COURSES).filter(function (c) { return c.Programme === programmeId; });
  const programme = getAllRecords_(SHEETS.PROGRAMMES).find(function (p) { return p.ProgrammeID === programmeId; });
  const overrides = getAllRecords_(SHEETS.COURSE_SECTIONS);
  const assignments = [];

  courses.forEach(function (course) {
    const sections = getSectionsForCourse_(course, programme);
    const hours = Number(course.LectureHoursPerWeek || 0) + Number(course.PracticalHoursPerWeek || 0);
    sections.forEach(function (section) {
      const facultyId = resolveEffectiveFaculty_(course.CourseCode, section, course.FacultyAssigned, overrides);
      if (facultyId) assignments.push({ courseCode: course.CourseCode, section: section, facultyId: facultyId, hours: hours });
    });
  });

  return assignments;
}
