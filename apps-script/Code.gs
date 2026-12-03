/**
 * MVTHS Robotics task leaderboard — task claim/complete backend.
 *
 * Deploy this as a Web App (Deploy > New deployment > Web app) with:
 *   - Execute as: Me
 *   - Who has access: Anyone
 * Then paste the /exec URL into TASKS_API_URL in src/js/tasks.js.
 *
 * The page reads the Name column's dropdown roster from doGet, then posts
 * JSON as text/plain (a "simple" CORS request) so the browser won't
 * preflight/block writes. Error responses are shown to the user; successful
 * writes are confirmed by re-reading the published CSV.
 */

var SHEET_ID = '1Vgi7cwCR110Nwbzy2nHhevbcVCJZGh3byrsZOwRQjqY';
var SHEET_NAME = ''; // '' = first sheet

var COLS = { task: 1, name: 2, points: 3, list: 4, start: 5, end: 6 };

function getSheet_() {
  var ss = SpreadsheetApp.openById(SHEET_ID);
  return SHEET_NAME ? ss.getSheetByName(SHEET_NAME) : ss.getSheets()[0];
}

function today_() {
  return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'M/d/yyyy');
}

function blank_(value) {
  return value === null || value === undefined || String(value).trim() === '';
}

// Loose name key: lowercase, letters/digits only. Mirrors nameKey in scoring.js.
function nameKey_(value) {
  return String(value == null ? '' : value).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function splitNames_(value) {
  return String(value == null ? '' : value)
    .split(/\s*(?:,|\/|\band\b|&)\s*/i)
    .map(function (name) { return name.trim(); })
    .filter(function (name) { return name.length > 0; });
}

function isIgnoredName_(name) {
  var key = nameKey_(name);
  return key === 'everyone' || key === 'mrl';
}

/**
 * Read the allowed names straight from the Name column's dropdown validation.
 * Handles both "list of items" and "list from a range" dropdowns.
 */
function dropdownNames_(sheet) {
  var lastRow = sheet.getMaxRows();
  if (lastRow < 2) return [];

  var rules = sheet.getRange(2, COLS.name, lastRow - 1, 1).getDataValidations();
  for (var i = 0; i < rules.length; i++) {
    var rule = rules[i][0];
    if (!rule) continue;
    if (rule.getCriteriaType() !== SpreadsheetApp.DataValidationCriteria.VALUE_IN_LIST) continue;

    var source = rule.getCriteriaValues()[0];
    var names = [];

    if (source && typeof source.getValues === 'function') {
      source.getValues().forEach(function (row) {
        row.forEach(function (value) {
          var v = String(value == null ? '' : value).trim();
          if (v) names.push(v);
        });
      });
    } else if (Object.prototype.toString.call(source) === '[object Array]') {
      source.forEach(function (value) {
        var v = String(value == null ? '' : value).trim();
        if (v) names.push(v);
      });
    }

    if (names.length) return names;
  }

  return [];
}

/**
 * The roster is the dropdown list. If the dropdown can't be read for some
 * reason, fall back to names already written in the sheet so claiming still
 * works.
 */
function getRoster_(sheet) {
  var names = [];
  try {
    names = dropdownNames_(sheet);
  } catch (err) {
    // Fall through to names already written in the sheet.
  }
  if (names.length) return names;

  var seen = {};
  var lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    sheet.getRange(2, COLS.name, lastRow - 1, 1).getValues().forEach(function (row) {
      splitNames_(row[0]).forEach(function (name) {
        if (name && !isIgnoredName_(name)) seen[nameKey_(name)] = name;
      });
    });
  }

  return Object.keys(seen).map(function (key) { return seen[key]; });
}

function findDropdownName_(inputKey, dropdownNames) {
  for (var i = 0; i < dropdownNames.length; i++) {
    if (nameKey_(dropdownNames[i]) === inputKey) return dropdownNames[i];
  }
  return null;
}

/**
 * Turn the submitted name into the exact dropdown name, or null if it isn't
 * on the roster.
 */
function resolveName_(input, dropdownNames) {
  var key = nameKey_(input);
  if (!key) return null;
  return findDropdownName_(key, dropdownNames);
}

/**
 * Find the row for a task.
 *   mode 'empty' — task matches and columns name+end are both blank (claim)
 *   otherwise    — task matches and end is blank; if a name is given, prefer a
 *                  row whose name matches loosely, else fall back to the first
 *                  matching row (reclaim / done)
 */
function findRow_(sheet, task, name, mode) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return -1;

  var values = sheet.getRange(2, 1, lastRow - 1, 6).getValues();
  var wantKey = nameKey_(name);
  var fallback = -1;

  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    if (String(row[COLS.task - 1]).trim() !== String(task).trim()) continue;

    var rowName = row[COLS.name - 1];
    var end = row[COLS.end - 1];

    if (mode === 'empty') {
      if (blank_(rowName) && blank_(end)) return i + 2;
      continue;
    }

    if (!blank_(end)) continue;
    if (fallback === -1) fallback = i + 2;
    if (wantKey && nameKey_(rowName) === wantKey) return i + 2;
  }

  return fallback;
}

function json_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function doGet() {
  var names = [];
  try {
    names = getRoster_(getSheet_());
  } catch (err) {
    // Return an empty roster; the client shows an error instead of a dropdown.
  }

  return json_({
    ok: true,
    service: 'task-leaderboard',
    names: names,
  });
}

function doPost(e) {
  var body;
  try {
    body = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ ok: false, error: 'bad json', message: 'The request could not be read.' });
  }

  var action = String(body.action || '');
  var task = String(body.task || '').trim();
  var name = String(body.name || '').trim();

  if (!task) {
    return json_({ ok: false, error: 'missing task', message: 'Pick a task first.' });
  }

  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
  } catch (err) {
    return json_({ ok: false, error: 'busy', message: 'The sheet is busy. Try again in a moment.' });
  }

  try {
    var sheet = getSheet_();
    var row;

    if (action === 'claim' || action === 'reclaim') {
      if (!name) {
        return json_({
          ok: false,
          error: 'missing name',
          message: 'Choose your name before claiming a task.',
        });
      }

      var roster = getRoster_(sheet);
      var canonicalName = resolveName_(name, roster);

      if (!canonicalName) {
        var hint = roster.length
          ? ' Use one of: ' + roster.join(', ') + '.'
          : ' Ask an admin to check the Name column dropdown.';
        return json_({
          ok: false,
          error: 'unknown name',
          message: '"' + name + '" isn\'t in the name dropdown.' + hint,
          allowed: roster,
        });
      }

      name = canonicalName;
    }

    if (action === 'claim') {
      row = findRow_(sheet, task, name, 'empty');
      if (row === -1) {
        return json_({
          ok: false,
          error: 'task already claimed',
          message: 'That task is already claimed.',
        });
      }
      sheet.getRange(row, COLS.name).setValue(name);
      sheet.getRange(row, COLS.start).setValue(today_());

    } else if (action === 'reclaim') {
      row = findRow_(sheet, task, name, 'any');
      if (row === -1) {
        return json_({ ok: false, error: 'task not found', message: 'That task could not be found.' });
      }
      sheet.getRange(row, COLS.name).setValue(name);
      sheet.getRange(row, COLS.start).setValue(today_());

    } else if (action === 'done') {
      row = findRow_(sheet, task, name, 'any');
      if (row === -1) {
        return json_({ ok: false, error: 'task not found', message: 'That task could not be found.' });
      }
      sheet.getRange(row, COLS.end).setValue(today_());

    } else {
      return json_({ ok: false, error: 'unknown action', message: 'Unknown action.' });
    }

    return json_({ ok: true, action: action, task: task, name: name, row: row });

  } finally {
    lock.releaseLock();
  }
}
