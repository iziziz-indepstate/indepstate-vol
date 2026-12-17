export function isSpxEarlyClose(date) {
  const monthDay = date.slice(5);
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return monthDay === '12-24' || monthDay === '07-03'
    || (day === 5 && monthDay >= '11-23' && monthDay <= '11-29');
}
