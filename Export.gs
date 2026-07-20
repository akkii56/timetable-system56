/**
 * Export.gs
 * ---------
 * CSV export. Deliberately CSV rather than a generated .xlsx or .pdf binary —
 * Apps Script can do those, but they're fragile (SpreadsheetApp/DriveApp
 * quota and permission edge cases) for something this simple. CSV opens
 * natively in Excel/Sheets and is trivial to generate reliably. For a
 * print-ready / PDF-style view, see PrintView.html instead, which uses the
 * browser's own "Print > Save as PDF" — also more reliable than generating
 * a PDF blob server-side, and lets the coordinator's browser handle layout.
 */

function exportTimetableCSV(token, programmeId, startDate, endDate) {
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

  rows.sort(function (a, b) {
    const ka = normalizeDate_(a.Date) + ' ' + a.TimeSlot, kb = normalizeDate_(b.Date) + ' ' + b.TimeSlot;
    return ka < kb ? -1 : 1;
  });

  const header = ['Date', 'Day', 'Time', 'Course', 'Section/Division', 'Faculty', 'Room', 'Status'];
  const lines = [header.map(csvEscape_).join(',')];
  rows.forEach(function (r) {
    lines.push([
      normalizeDate_(r.Date), r.Day, r.TimeSlot, r.CourseCode, r.Division,
      facultyMap[r.FacultyID] || r.FacultyID, r.RoomNumber, r.Status
    ].map(csvEscape_).join(','));
  });

  return {
    filename: 'timetable_' + programmeId + '_' + startDate + '_to_' + endDate + '.csv',
    csvContent: lines.join('\n'),
    rowCount: rows.length
  };
}

function csvEscape_(value) {
  const s = String(value === undefined || value === null ? '' : value);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
