export function normalizeDisplayPointLimit(value) {
  if (value == null || value === '') return null;
  const number = Math.floor(Math.abs(Number(value)));
  return Number.isFinite(number) && number > 0 ? number : null;
}

// Append the optional series without changing the indices of the flow datasets.
export function withUnderlying(series, config, priceKey) {
  if (config.showUnderlying !== true) return series;
  const points = series.datasets[0]?.pointMeta || [];
  return {
    ...series,
    datasets: [...series.datasets, {
      seriesKey: 'underlying', label: 'Underlying', yAxisID: 'underlying',
      data: points.map((point) => Number.isFinite(point[priceKey]) && point[priceKey] > 0 ? point[priceKey] : null),
      pointMeta: points, borderColor: 'rgba(156,163,175,0.55)', borderWidth: 3,
      drawOrder: -1, hiddenInLegend: true, alwaysVisible: true
    }]
  };
}

export function localFlowTime(timestamp) {
  if (!timestamp) return '';
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return '';
  return [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((value) => String(value).padStart(2, '0')).join(':');
}

const tradePercent = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 2 });

export function formatSkippedTrades(skipped, trades) {
  if (skipped * 10 <= trades) return '';
  return `Skipped trades ${skipped} (${tradePercent.format(skipped / trades)})`;
}

const easternDate = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit'
});

export function flowAxisCalendar(timestamps, eastern) {
  const days = timestamps.map((timestamp) => {
    const date = new Date(timestamp || '');
    if (!Number.isFinite(date.getTime())) return '';
    if (eastern) return easternDate.format(date);
    return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
      .map((value) => String(value).padStart(2, '0')).join('-');
  });
  const boundaries = [];
  let previous = '';
  days.forEach((day, index) => {
    if (!day) return;
    if (previous && day !== previous) boundaries.push(index);
    previous = day;
  });
  const showYear = days.find(Boolean)?.slice(0, 4) !== previous.slice(0, 4);
  const dateLabels = boundaries.length ? days.map((day) => {
    if (!day) return '';
    const [year, month, date] = day.split('-');
    return `${date}/${month}${showYear ? `/${year.slice(2)}` : ''}`;
  }) : [];
  return { boundaries, dateLabels };
}

// X remains an observation index. Only label whole observations.
export function flowTimeSplits(plot, min, max, count, labelWidth = 90) {
  const first = Math.max(0, Math.ceil(min));
  const last = Math.min(count - 1, Math.floor(max));
  if (last < first) return [];
  if (last === first) return [first];
  const width = plot.over?.clientWidth || plot.width || 100;
  const intervals = Math.min(last - first, Math.max(1, Math.floor(width / labelWidth)));
  return Array.from({ length: intervals + 1 }, (_, index) => first + Math.round(index * (last - first) / intervals));
}
