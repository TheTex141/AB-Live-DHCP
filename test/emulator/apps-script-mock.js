/* Minimal stand-ins for the Google Apps Script services Code.gs uses, so the real file can run in Node.
   UrlFetchApp is synchronous in Apps Script, so here it shells out to curl. */
'use strict';
const { execFileSync } = require('child_process');
const crypto = require('crypto');

function makeSheet(name) {
  let grid = [];
  const sh = {
    name, grid: () => grid, hidden: new Set(),
    getName: () => name,
    getMaxRows: () => 1000,
    getLastRow: () => { let n = grid.length; while (n > 0 && grid[n - 1].every((c) => c === '' || c == null)) n--; return n; },
    setFrozenRows() {}, hideColumns(c) { sh.hidden.add(c); },
    clearContents() { grid = []; },
    getRange(r, c, nr = 1, nc = 1) {
      const range = {
        getSheet: () => sh, getRow: () => r, getColumn: () => c, getLastRow: () => r + nr - 1,
        getValues() { const out = []; for (let i = 0; i < nr; i++) { const row = []; for (let j = 0; j < nc; j++) row.push((grid[r - 1 + i] || [])[c - 1 + j] ?? ''); out.push(row); } return out; },
        setValues(v) { for (let i = 0; i < nr; i++) { grid[r - 1 + i] = grid[r - 1 + i] || []; for (let j = 0; j < nc; j++) grid[r - 1 + i][c - 1 + j] = v[i][j]; } for (const row of grid) for (let k = 0; k < row.length; k++) if (row[k] === undefined) row[k] = ''; return range; },
        clearContent() { for (let i = 0; i < nr; i++) if (grid[r - 1 + i]) for (let j = 0; j < nc; j++) grid[r - 1 + i][c - 1 + j] = ''; return range; },
        setFontWeight: () => range, setBackground: () => range, setFontColor: () => range, setDataValidation: () => range,
        protect: () => ({ setDescription() {}, setWarningOnly() {} }),
      };
      return range;
    },
  };
  return sh;
}

function makeGlobals({ spreadsheetId, spreadsheetName = 'Studio reservations' }) {
  const sheets = new Map();
  const props = {};
  const ss = {
    getId: () => spreadsheetId, getName: () => spreadsheetName,
    getSheetByName: (n) => sheets.get(n) || null,
    insertSheet: (n) => { const s = makeSheet(n); sheets.set(n, s); return s; },
  };
  const validation = { requireValueInList: () => validation, setAllowInvalid: () => validation, build: () => ({}) };
  return {
    sheets, props, ss,
    SpreadsheetApp: { getActive: () => ss, newDataValidation: () => validation, getUi: () => ({ alert() {} }) },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: (k) => (k in props ? props[k] : null), setProperty: (k, v) => { props[k] = String(v); },
      setProperties: (o) => { for (const [k, v] of Object.entries(o)) props[k] = String(v); }, getProperties: () => ({ ...props }),
      deleteProperty: (k) => { delete props[k]; }, deleteAllProperties: () => { for (const k of Object.keys(props)) delete props[k]; },
    }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'sha256' }, Charset: { UTF_8: 'utf8' },
      computeDigest: (alg, s) => Array.from(crypto.createHash('sha256').update(s, 'utf8').digest()).map((b) => (b > 127 ? b - 256 : b)),
      getUuid: () => crypto.randomUUID(),
    },
    UrlFetchApp: { fetch(url, opt) {
      const args = ['-s', '-X', String(opt.method || 'get').toUpperCase(), '-H', 'Content-Type: application/json', '-w', '\n%{http_code}'];
      if (opt.payload != null) args.push('--data-binary', opt.payload);
      args.push(url);
      const out = execFileSync('curl', args, { encoding: 'utf8' });
      const i = out.lastIndexOf('\n'); const body = out.slice(0, i), code = Number(out.slice(i + 1));
      return { getResponseCode: () => code, getContentText: () => body };
    } },
    ScriptApp: { getProjectTriggers: () => [], deleteTrigger() {}, newTrigger: () => ({ timeBased: () => ({ everyMinutes: () => ({ create() {} }) }) }) },
  };
}
module.exports = { makeGlobals };
