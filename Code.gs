/**
 * Code.gs
 * -------
 * Web app entry point. Deploy via Deploy > New deployment > Web app.
 */

function doGet(e) {
  const page = (e && e.parameter && e.parameter.page) || 'Login';

  try {
    const template = HtmlService.createTemplateFromFile(page);
    return template.evaluate()
      .setTitle('University Timetable Management System')
      .addMetaTag('viewport', 'width=device-width, initial-scale=1')
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
  } catch (err) {
    // A blank-looking screen after a successful login almost always means THIS
    // caught here: the requested page (e.g. "Dashboard") doesn't exist under
    // that exact name in the Apps Script project — usually a copy/paste
    // mismatch (extra/missing extension, different capitalization, a typo)
    // rather than a bug in the page itself. Show that clearly instead of
    // letting it fall through to Apps Script's bare, easy-to-mistake-for-blank
    // default error page.
    return HtmlService.createHtmlOutput(
      '<div style="font-family:sans-serif;max-width:560px;margin:60px auto;padding:24px;' +
      'border:1px solid #f5c2c7;background:#f8d7da;border-radius:8px;color:#58151c;">' +
      '<h3 style="margin-top:0;">Could not load "' + page + '"</h3>' +
      '<p>' + err.message + '</p>' +
      '<p>This almost always means there is no file named exactly <code>' + page + '</code> ' +
      '(HTML type, no extension in the name) in this Apps Script project — check for a typo, ' +
      'wrong capitalization, or a missing file from the copy/paste setup.</p>' +
      '<p><a href="?page=Login">&larr; Back to Login</a></p>' +
      '</div>'
    ).setTitle('Page Error');
  }
}

/** Lets HTML files include other HTML/CSS/JS partials: <?!= include('Shared'); ?> */
function include(filename) {
  return HtmlService.createHtmlOutputFromFile(filename).getContent();
}

// ---------------------------------------------------------------------------
// Dashboard data endpoint — called from Dashboard.html via google.script.run
// ---------------------------------------------------------------------------
function getDashboardData(token) {
  const user = getSessionUser_(token);
  if (!user) throw new Error('Session expired. Please log in again.');

  const today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  let timetable = getAllRecords_(SHEETS.TIMETABLE);
  let events = getAllRecords_(SHEETS.EVENTS);
  const faculty = getAllRecords_(SHEETS.FACULTY);
  const rooms = getAllRecords_(SHEETS.CLASSROOMS);

  // Scope to programme for Coordinators; Faculty see only their own lectures
  if (user.role === 'Coordinator') {
    timetable = timetable.filter(function (t) { return t.Programme === user.linkedId; });
    events = events.filter(function (ev) { return ev.Programme === user.linkedId; });
  } else if (user.role === 'Faculty') {
    timetable = timetable.filter(function (t) { return t.FacultyID === user.linkedId; });
  }

  const todaysLectures = timetable.filter(function (t) { return t.Date === today && t.Status !== 'Cancelled'; });
  const facultyOccupiedToday = uniqueCount_(todaysLectures.map(function (t) { return t.FacultyID; }));
  const roomsOccupiedToday = uniqueCount_(todaysLectures.map(function (t) { return t.RoomNumber; }));

  return {
    role: user.role,
    name: user.name,
    todaysLectureCount: todaysLectures.length,
    facultyOccupiedToday: facultyOccupiedToday,
    facultyTotal: faculty.length,
    roomsOccupiedToday: roomsOccupiedToday,
    roomsTotal: rooms.length,
    todaysEvents: events.filter(function (ev) { return ev.Date === today; }).length,
    totalLectures: timetable.filter(function (t) { return t.Status !== 'Cancelled'; }).length,
    cancelledLectures: timetable.filter(function (t) { return t.Status === 'Cancelled'; }).length,
    todaysLectures: todaysLectures.map(function (t) {
      return { time: t.TimeSlot, course: t.CourseCode, faculty: t.FacultyID, room: t.RoomNumber, division: t.Division, status: t.Status };
    })
  };
}

function uniqueCount_(arr) {
  return Array.from(new Set(arr.filter(Boolean))).length;
}
