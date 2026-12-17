export function rangeWithCandles(min, max, candles) {
  let low = min ?? Infinity;
  let high = max ?? -Infinity;
  for (const candle of candles) {
    if (!candle) continue;
    low = Math.min(low, candle.low);
    high = Math.max(high, candle.high);
  }
  if (!Number.isFinite(low) || !Number.isFinite(high)) return [0, 1];
  const padding = Math.max(0.5, (high - low) * 0.06);
  return [low - padding, high + padding];
}

export function drawCandles(plot, candles) {
  const { ctx, bbox } = plot;
  const x = (index) => plot.valToPos(index, 'x', true);
  const y = (price) => plot.valToPos(price, 'y', true);
  const width = Math.max(1, Math.min(12, Math.abs(x(1) - x(0)) * 0.65));
  ctx.save();
  ctx.beginPath();
  ctx.rect(bbox.left, bbox.top, bbox.width, bbox.height);
  ctx.clip();
  ctx.lineWidth = 1;
  candles.forEach((candle, index) => {
    if (!candle) return;
    const center = x(index);
    if (center < bbox.left || center > bbox.left + bbox.width) return;
    const top = y(Math.max(candle.open, candle.close));
    const bottom = y(Math.min(candle.open, candle.close));
    const color = candle.close >= candle.open ? '#7d9bb4' : '#b58496';
    ctx.strokeStyle = ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(center, y(candle.high));
    ctx.lineTo(center, y(candle.low));
    ctx.stroke();
    ctx.fillRect(center - width / 2, top, width, Math.max(bottom - top, 1));
  });
  ctx.restore();
}
