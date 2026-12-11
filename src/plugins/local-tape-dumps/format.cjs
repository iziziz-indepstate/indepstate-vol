const CAPTURE_ZONE = 'Asia/Nicosia';
const FILTER_SLUG = /^[a-z0-9][a-z0-9-]*$/i;
const FILE_NAME = /^(\d{4}-\d{2}-\d{2})-([a-z0-9][a-z0-9-]*)-flow\.csv$/i;
const COLUMNS = [
  'timestamp', 'timezone', 'underlying', 'expiration', 'strike', 'call_put', 'trade_price',
  'size/contracts', 'premium', 'bid', 'ask', 'mid', 'underlying_price', 'aggressor/buy_sell',
  'condition/flag', 'trade_id/sequence', 'complex_order_id', 'exchange', 'IV', 'delta',
  'gamma', 'oi', 'tape_id'
];

function isDate(value) {
  const ms = Date.parse(value);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(ms)
    && new Date(ms).toISOString().slice(0, 10) === value;
}

function readCsv(text) {
  const rows = [];
  const fields = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n|\n|\r|$)/y;
  const csv = text.replace(/^\uFEFF/, '');
  let row = [];
  while (fields.lastIndex < csv.length) {
    const match = fields.exec(csv);
    if (!match) throw new Error('Invalid CSV field');
    row.push(match[1] == null ? match[2] : match[1].replace(/""/g, '"'));
    if (match[3] === ',') {
      if (fields.lastIndex < csv.length) continue;
      row.push('');
    }
    if (row.length > 1 || row[0] !== '') rows.push(row);
    row = [];
  }
  return rows;
}

function captureZoneForRows(rows, zoneIndex) {
  return rows.find((row) => row[zoneIndex]?.includes('/'))?.[zoneIndex] || CAPTURE_ZONE;
}

module.exports = { CAPTURE_ZONE, FILTER_SLUG, FILE_NAME, COLUMNS, isDate, readCsv, captureZoneForRows };
