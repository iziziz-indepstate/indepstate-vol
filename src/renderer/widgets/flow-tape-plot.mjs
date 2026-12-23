import { FLOW_TAPE_DEFAULT_LOOKBACK_MIN_CONTRACTS, FLOW_TAPE_DOTS } from '../../shared/flow-tape-history.mjs';

const contracts = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
export const optionTypes = [
  { key: 'call', label: 'Call', color: '#f97316' },
  { key: 'put', label: 'Put', color: '#3b82f6' }
];
export const sides = ['sell', 'buy'];
const dotColors = { green: '#4ade80', yellow: '#facc15', red: '#fb525d' };
const background = '#0f1117';
const minimumOpacity = 0.2;
const decayRefreshMs = 250;

export function formatContracts(value) {
  return contracts.format(value);
}

export function formatNet(value) {
  if (value == null) return '—';
  return `${value > 0 ? '+' : ''}${formatContracts(value === 0 ? 0 : value)}`;
}

export function tapeBarVolume(volume, side, netMode) {
  if (!netMode) return volume?.[side] ?? 0;
  return Math.max(0, (volume?.net ?? 0) * (side === 'sell' ? -1 : 1));
}

export function tapeBarDetail(row, type, side, netMode, trackMode) {
  const volume = row[type.key];
  const total = tapeBarVolume(volume, side, netMode);
  if (!total) return '';
  const net = formatNet(volume.net);
  if (netMode) return `${type.label} NET ${net} contracts`;
  if (trackMode) return `${type.label} ${side.toUpperCase()} ${formatContracts(total)} contracts`;
  return `${type.label} ${side.toUpperCase()} ${formatContracts(total)} contracts · Matched ${formatContracts(volume.matched)} · Net ${net}`;
}

export function tapeSpotPosition(rows, spot) {
  if (spot == null || !rows.length || spot > rows[0].strike || spot < rows.at(-1).strike) return null;
  const index = rows.findIndex(({ strike }) => strike <= spot);
  const lower = rows[index].strike;
  if (lower === spot) return (index + 0.5) / rows.length;
  const upper = rows[index - 1].strike;
  return (index + 0.5 - (spot - lower) / (upper - lower)) / rows.length;
}

function showsTapeDot(value, minContracts) {
  return value != null && Math.abs(value) >= minContracts;
}

function tapeDotValues(value) {
  return Array.isArray(value) ? value.filter(Boolean) : [value];
}

export function tapeHistoryScale(rows, minContracts, netMode, max = 0) {
  for (const { call, put, history } of rows) {
    if (netMode) max = Math.max(max, Math.abs(call?.net ?? 0), Math.abs(put?.net ?? 0));
    for (const entry of history ?? []) {
      for (const { key } of optionTypes) {
        for (const value of tapeDotValues(entry?.[key])) {
          if (showsTapeDot(value, minContracts)) max = Math.max(max, Math.abs(value));
        }
      }
    }
  }
  return max;
}

export function hasTapeDots(history, minContracts = FLOW_TAPE_DEFAULT_LOOKBACK_MIN_CONTRACTS) {
  return history?.some((entry) => optionTypes.some(({ key }) =>
    tapeDotValues(entry?.[key]).some((value) => value && showsTapeDot(value, minContracts)))) ?? false;
}

function matchedPattern(context) {
  const tile = context.canvas.ownerDocument.createElement('canvas');
  tile.width = tile.height = 5;
  const paint = tile.getContext('2d');
  paint.strokeStyle = 'rgba(255,255,255,0.65)';
  paint.beginPath();
  paint.moveTo(-1, 4);
  paint.lineTo(4, -1);
  paint.moveTo(2, 6);
  paint.lineTo(6, 2);
  paint.stroke();
  return context.createPattern(tile, 'repeat');
}

export function createFlowTapePlot(canvas) {
  const context = canvas.getContext('2d');
  const view = canvas.ownerDocument.defaultView;
  const hatch = matchedPattern(context);
  let width = 0;
  let height = 0;
  let strikeColumn = 56;
  let textColor;
  let font;
  let rows = [];
  let netMode = false;
  let trackMode = false;
  let lookbackMinContracts = FLOW_TAPE_DEFAULT_LOOKBACK_MIN_CONTRACTS;
  let maxVolume = 0;
  let spot = null;
  let frame = null;
  let decayMinutes = 0;
  let decayTimer;

  function geometry() {
    const half = Math.max(0, width - strikeColumn) / 2;
    const rowHeight = height / rows.length;
    return {
      half, rowHeight, center: strikeColumn + half,
      barHeight: Math.min(7, rowHeight * 0.275),
      scale: maxVolume > 0 ? half * 0.8 / maxVolume : 0
    };
  }

  function horizontalLine(x, y, color, dash = []) {
    context.strokeStyle = color;
    context.setLineDash(dash);
    context.beginPath();
    context.moveTo(x, y);
    context.lineTo(width, y);
    context.stroke();
    context.setLineDash([]);
  }

  function draw() {
    frame = null;
    view.clearTimeout(decayTimer);
    decayTimer = undefined;
    if (!width || !height || !rows.length) return;
    const now = decayMinutes > 0 ? Date.now() : 0;
    let fading = false;
    const ratio = view.devicePixelRatio || 1;
    const bitmapWidth = Math.round(width * ratio);
    const bitmapHeight = Math.round(height * ratio);
    if (canvas.width !== bitmapWidth) canvas.width = bitmapWidth;
    if (canvas.height !== bitmapHeight) canvas.height = bitmapHeight;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, width, height);
    context.textBaseline = 'middle';
    const { center, scale, barHeight, rowHeight } = geometry();
    const labelStep = Math.max(1, Math.ceil(12 / rowHeight));
    const dotSize = Math.min(3, Math.max(1.5, rowHeight * 0.21));
    context.fillStyle = 'rgba(255,255,255,0.025)';
    for (let index = 1; index < rows.length; index += 2) {
      context.fillRect(0, index * rowHeight, width, rowHeight);
    }
    context.strokeStyle = 'rgba(255,255,255,0.6)';
    context.beginPath();
    context.moveTo(center, 0);
    context.lineTo(center, height);
    context.stroke();

    for (const [index, row] of rows.entries()) {
      const top = index * rowHeight;
      const showDots = hasTapeDots(row.history, lookbackMinContracts);
      if (index % labelStep === 0 && (index === 0 || top + 12 <= height)) {
        context.font = `600 11px ${font}`;
        context.textAlign = 'left';
        context.fillStyle = textColor;
        const labelY = rowHeight < 12 ? top + 6 : top + rowHeight / 2;
        context.fillText(formatContracts(row.strike), 0, labelY, strikeColumn - 5);
      }
      for (const [lane, type] of optionTypes.entries()) {
        const y = top + rowHeight * (lane ? 0.75 : 0.25);
        const volume = row[type.key];
        for (const side of sides) {
          const value = tapeBarVolume(volume, side, netMode);
          if (!value) continue;
          const size = value * scale;
          const left = side === 'sell' ? center - size : center;
          const matched = netMode ? 0 : volume.matched;
          let opacity = 1;
          if (decayMinutes > 0) {
            const buyTime = volume.buyTimeMs ?? -Infinity;
            const sellTime = volume.sellTimeMs ?? -Infinity;
            const lastTrade = netMode || trackMode ? Math.max(buyTime, sellTime) : side === 'buy' ? buyTime : sellTime;
            if (Number.isFinite(lastTrade)) {
              const ageMinutes = Math.max(0, now - lastTrade) / 60_000;
              const progress = Math.min(1, ageMinutes / decayMinutes);
              opacity = minimumOpacity + (1 - minimumOpacity) * (1 - progress);
              fading ||= progress < 1;
            }
          }
          if (opacity < 1) context.globalAlpha = opacity;
          if (matched < value) {
            context.fillStyle = type.color;
            context.fillRect(left, y - barHeight / 2, size, barHeight);
          }
          if (matched) {
            const matchedSize = matched * scale;
            context.fillStyle = hatch;
            context.fillRect(side === 'sell' ? center - matchedSize : center, y - barHeight / 2, matchedSize, barHeight);
          }
          if (opacity < 1) context.globalAlpha = 1;
          if (rowHeight >= 18) {
            const edge = side === 'sell' ? left - 3 : left + size + 3;
            const space = side === 'sell' ? edge - strikeColumn : width - edge;
            if (space > 8) {
              context.font = `9px ${font}`;
              context.textAlign = side === 'sell' ? 'right' : 'left';
              context.fillStyle = textColor;
              context.fillText(value >= 1000 ? compact.format(value) : formatContracts(value), edge, y, space);
            }
          }
        }
        if (!showDots) continue;
        for (const [age, past] of row.history.entries()) {
          for (const value of tapeDotValues(past?.[type.key])) {
            if (!showsTapeDot(value, lookbackMinContracts)) continue;
            context.fillStyle = dotColors[FLOW_TAPE_DOTS[age].color];
            context.strokeStyle = background;
            context.beginPath();
            context.arc(center + value * scale, y, dotSize, 0, 2 * Math.PI);
            context.fill();
            context.stroke();
          }
        }
      }
    }
    if (spot != null) horizontalLine(strikeColumn, spot * height, '#facc15', [4, 3]);
    if (fading) decayTimer = view.setTimeout(schedule, decayRefreshMs);
  }

  function schedule() {
    if (frame === null) frame = view.requestAnimationFrame(draw);
  }

  return {
    setDecayMinutes(minutes) {
      if (decayMinutes === minutes) return;
      decayMinutes = minutes;
      if (minutes === 0) view.clearTimeout(decayTimer);
      schedule();
    },
    resize(nextWidth, nextHeight) {
      width = nextWidth;
      height = nextHeight;
      const style = view.getComputedStyle(canvas);
      strikeColumn = parseFloat(style.getPropertyValue('--strike-column')) || 56;
      textColor = style.getPropertyValue('--text').trim() || '#ddd';
      font = style.fontFamily || 'sans-serif';
      schedule();
    },
    update(nextRows, { net, track = false, scale, spotPosition, minContracts = FLOW_TAPE_DEFAULT_LOOKBACK_MIN_CONTRACTS }) {
      rows = nextRows;
      netMode = net;
      trackMode = track;
      lookbackMinContracts = minContracts;
      maxVolume = scale;
      spot = spotPosition;
      schedule();
    },
    hitBar(index, pointer) {
      if (!width || !height || !rows[index]) return -1;
      const bounds = canvas.getBoundingClientRect();
      const { center, scale, rowHeight, barHeight } = geometry();
      const dx = pointer.x - bounds.left - center;
      const withinRow = pointer.y - bounds.top - index * rowHeight;
      const lane = withinRow < rowHeight / 2 ? 0 : 1;
      const side = dx < 0 ? 0 : 1;
      const y = rowHeight * (lane ? 0.75 : 0.25);
      const volume = tapeBarVolume(rows[index][optionTypes[lane].key], sides[side], netMode);
      return volume && Math.abs(dx) <= volume * scale && Math.abs(withinRow - y) <= barHeight / 2
        ? lane * sides.length + side : -1;
    },
    destroy() {
      view.clearTimeout(decayTimer);
      if (frame !== null) view.cancelAnimationFrame(frame);
    }
  };
}
