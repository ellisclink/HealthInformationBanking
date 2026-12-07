// Week 9: read-only projections, never DoseLog records or duplicated stored events.
const { findAll } = require('./db');
const { zonedTime, localDate, addDays, validZone } = require('./reminders');
const { medRow } = require('./medications');
const intervals = { once_daily: 1, twice_daily: 1, three_times_daily: 1, four_times_daily: 1, every_other_day: 2, weekly: 7 };
function project(meds, from, to, viewerZone, now = Date.now()) {
  const events = [];
  for (const m of meds) {
    const step = intervals[m.frequency];
    if (m.status !== 'active' || !step || !m.start_date) continue;
    const zone = validZone(m.time_zone) ? m.time_zone : viewerZone;
    const times = [...new Set((m.schedule_times || []).map(t => t.slice(0, 5)))].filter(t => /^([01]\d|2[0-3]):[0-5]\d$/.test(t));
    const first = localDate(new Date(Math.max(from, now)), zone);
    const last = localDate(new Date(to), zone);
    // Clamp work to the requested window. Calendar's default is a finite two-year window.
    for (let day = first; day <= last; day = addDays(day, 1)) {
      if (day < m.start_date || (m.end_date && day > m.end_date)) continue;
      if (Math.round((Date.parse(day) - Date.parse(m.start_date)) / 86400000) % step) continue;
      for (const time of times) {
        const instant = zonedTime(day, time, zone).getTime();
        if (instant < Math.max(from, now) || instant >= to) continue;
        events.push({ event_id: `medication:${m.medication_id}:${day}:${time}`, source_medication_id: m.medication_id,
          title: `${m.medication_name} — planned dose`, description: `${m.dose_amount} ${m.dose_unit}${m.instructions ? ' · ' + m.instructions : ''}`,
          category: 'medication', status: 'scheduled', start_time: new Date(instant).toISOString(), end_time: null,
          all_day: false, recurrence_type: null, occurrence_date: day, time_zone: zone });
      }
    }
  }
  return events;
}
async function medicationEvents(user, from, to, zone) {
  return project((await findAll('Medication', { user_id: user.user_id })).map(medRow), from, to, zone);
}
module.exports = { project, medicationEvents };
