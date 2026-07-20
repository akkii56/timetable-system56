/**
 * Utilities.gs
 * ------------
 * Small shared helpers used across multiple modules.
 */

/** Formats a Date or date-string as 'yyyy-MM-dd' in the script's timezone. */
function formatDate_(date) {
  return Utilities.formatDate(new Date(date), Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

/**
 * Google Sheets silently auto-converts 'yyyy-MM-dd'-looking strings into real
 * Date objects when they're written or read. Every place in this project that
 * compares a Date column against a string date MUST run both sides through
 * this first, or the comparison will randomly fail depending on how the cell
 * happened to be typed.
 */
function normalizeDate_(value) {
  if (value instanceof Date) return Utilities.formatDate(value, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  return String(value).trim();
}

/** Returns the weekday name for a date string. */
function dayNameOf_(dateStr) {
  const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  return dayNames[new Date(dateStr).getDay()];
}

/** Wraps a function call and returns a consistent {success, data, error} envelope,
 * so client-side google.script.run.withFailureHandler() always has something clean to parse. */
function safeCall_(fn) {
  try {
    return { success: true, data: fn() };
  } catch (err) {
    return { success: false, error: err.message };
  }
}
