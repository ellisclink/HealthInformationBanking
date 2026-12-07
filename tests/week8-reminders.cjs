const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const dbPath = require.resolve('../Parse/cloud/lib/db');
let rows, sequence, failNextEventSave;
class Row {
  constructor(cls, values) { this.className = cls; this.id = `id${++sequence}`; this.values = { ...values }; }
  get(k) { return this.values[k]; }
  async destroy() { rows = rows.filter(r => r !== this); }
}
const db = {
  param: (q, k) => q?.[k],
  isId: v => typeof v === 'string' && /^[a-z0-9]+$/i.test(v),
  isDate: v => /^\d{4}-\d{2}-\d{2}$/.test(v),
  isDateTime: v => typeof v === 'string' && !isNaN(Date.parse(v)),
  toRow: (r, key, fields) => Object.fromEntries([[key, r.id], ...fields.map(f => [f, r.get(f) instanceof Date ? r.get(f).toISOString() : r.get(f) ?? null])]),
  findAll: async (cls, where) => rows.filter(r => r.className === cls && Object.entries(where).every(([k,v]) => r.get(k) === v)),
  getOwned: async (cls, id, uid) => rows.find(r => r.className === cls && r.id === id && r.get('user_id') === uid),
  save: async (r, changes) => {
    if (r.className === 'CalendarEvent' && failNextEventSave) { failNextEventSave = false; throw Error('database unavailable'); }
    Object.assign(r.values, changes); return r;
  },
  create: async (cls, values) => {
    if (cls === 'CalendarEvent' && failNextEventSave) { failNextEventSave = false; throw Error('database unavailable'); }
    const r = new Row(cls, values); rows.push(r); return r;
  },
  destroy: async r => r.destroy(), audit: async () => {},
  optText: (v, max) => v && v.length > max ? { error: 'too long' } : { value: v?.trim() || null },
  fail: (status, error) => ({ status, error }),
};
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: db };
const reminders = require('../Parse/cloud/lib/reminders');
const calendar = require('../Parse/cloud/lib/calendar');
const user = { user_id: 'patient1' }, ctx = {};
const body = () => ({ reminder_type: 'appointment', title: 'Checkup', schedule_type: 'once', remind_at: '2099-06-10T14:30:00Z', time_zone: 'America/New_York' });
beforeEach(() => { rows = []; sequence = 0; failNextEventSave = false; });
const events = () => rows.filter(r => r.className === 'CalendarEvent');
test('new appointment uses chosen instant and timezone; edits reuse one event; delete removes it', async () => {
  const created = await reminders.create(body(), user, ctx);
  assert.equal(created.status, 201);
  const id = created.reminder.reminder_id, eventId = created.reminder.linked_id;
  assert.equal(events().length, 1);
  assert.equal(events()[0].get('start_time').toISOString(), body().remind_at.replace('Z', '.000Z'));
  assert.equal(events()[0].get('time_zone'), 'America/New_York');
  const changes = { title: 'Rescheduled checkup', remind_at: '2099-06-11T15:00:00Z' };
  for (let n = 0; n < 2; n++) assert.equal((await reminders.update(id, changes, user, ctx)).status, 200);
  assert.equal(events().length, 1); assert.equal(events()[0].id, eventId);
  assert.equal(events()[0].get('title'), changes.title);
  assert.equal(events()[0].get('start_time').toISOString(), '2099-06-11T15:00:00.000Z');
  await reminders.update(id, { active: false }, user, ctx);
  assert.equal(events().length, 1);
  await reminders.remove(id, user, ctx);
  assert.equal(events().length, 0);
});
test('pre-existing calendar appointment is not duplicated, edited or deleted', async () => {
  const event = await db.create('CalendarEvent', { user_id: user.user_id, title: 'Original' });
  const created = await reminders.create({ ...body(), linked_id: event.id }, user, ctx);
  await reminders.update(created.reminder.reminder_id, { title: 'Reminder only' }, user, ctx);
  assert.equal(events().length, 1); assert.equal(event.get('title'), 'Original');
  await reminders.remove(created.reminder.reminder_id, user, ctx);
  assert.equal(events().length, 1);
});
test('invalid recurrence, past date and foreign links create no calendar event', async () => {
  assert.equal((await reminders.create({ ...body(), schedule_type: 'daily', times: ['08:00'] }, user, ctx)).status, 400);
  assert.equal((await reminders.create({ ...body(), remind_at: '2000-01-01T00:00:00Z' }, user, ctx)).status, 400);
  const foreign = await db.create('CalendarEvent', { user_id: 'other' });
  assert.equal((await reminders.create({ ...body(), linked_id: foreign.id }, user, ctx)).status, 404);
  assert.equal(rows.filter(r => r.className === 'Reminder').length, 0);
});
test('changing appointment to custom removes only its generated event', async () => {
  const created = await reminders.create(body(), user, ctx);
  assert.equal((await reminders.update(created.reminder.reminder_id, { reminder_type: 'custom', linked_id: null }, user, ctx)).status, 200);
  assert.equal(events().length, 0);
});
test('failed event creation rolls back reminder; failed event update restores reminder', async () => {
  failNextEventSave = true;
  await assert.rejects(reminders.create(body(), user, ctx), /database unavailable/);
  assert.equal(rows.length, 0);
  const created = await reminders.create(body(), user, ctx);
  failNextEventSave = true;
  await assert.rejects(reminders.update(created.reminder.reminder_id, { title: 'Changed' }, user, ctx));
  assert.equal((await reminders.get(created.reminder.reminder_id, user)).reminder.title, 'Checkup');
});
test('another reminder cannot take ownership of a generated appointment', async () => {
  const created = await reminders.create(body(), user, ctx);
  assert.equal((await reminders.create({ ...body(), linked_id: created.reminder.linked_id }, user, ctx)).status, 400);
  assert.equal(events().length, 1);
});
test('calendar edit and delete direct users to the owning reminder', async () => {
  const created = await reminders.create(body(), user, ctx);
  assert.equal((await calendar.update(created.reminder.linked_id, { title: 'Changed' }, user)).status, 409);
  assert.equal((await calendar.remove(created.reminder.linked_id, user)).status, 409);
  assert.equal(events().length, 1);
});

test('snoozing a fired reminder never moves its calendar appointment', async () => {
  const created = await reminders.create(body(), user, ctx);
  const stored = rows.find(r => r.id === created.reminder.reminder_id);
  await db.save(stored, { last_fired_at: new Date(), active: false });
  const before = events()[0].get('start_time').toISOString();
  await reminders.snooze(stored.id, 10, user, ctx);
  await reminders.update(stored.id, { title: 'Same appointment, new label' }, user, ctx);
  assert.equal(events()[0].get('start_time').toISOString(), before);
});

const { project } = require('../Parse/cloud/lib/medicationCalendar');
const baseMed = () => ({ medication_id: 'med1', medication_name: 'Example', status: 'active', frequency: 'twice_daily', schedule_times: ['08:00', '20:00', '08:00'], time_zone: 'America/New_York', start_date: '2099-06-10', end_date: '2099-06-11', dose_amount: 1, dose_unit: 'tablet' });
const projectMed = m => project([m], Date.parse('2099-06-10'), Date.parse('2099-06-13'), 'UTC', 0);
test('medication projection produces unique timed doses and inclusive end date', () => {
  const result = projectMed(baseMed());
  assert.equal(result.length, 4);
  assert.equal(new Set(result.map(e => e.event_id)).size, 4);
  assert.equal(result[0].start_time, '2099-06-10T12:00:00.000Z');
  assert.equal(result[0].source_medication_id, 'med1');
});
test('schedule edits, stop, resume and unsupported frequencies reflect on reload without writes', () => {
  const m = baseMed();
  assert.deepEqual(projectMed(m), projectMed(m));
  m.schedule_times = ['09:00']; assert.equal(projectMed(m).length, 2);
  assert.equal(projectMed(m)[0].start_time, '2099-06-10T13:00:00.000Z');
  for (const status of ['paused', 'discontinued', 'completed']) assert.equal(projectMed({ ...m, status }).length, 0);
  for (const frequency of ['as_needed', 'other']) assert.equal(projectMed({ ...m, frequency }).length, 0);
  assert.equal(projectMed({ ...m, start_date: null }).length, 0);
});
test('weekly and alternate-day schedules use start date as anchor', () => {
  const m = { ...baseMed(), schedule_times: ['08:00'], end_date: null };
  assert.equal(projectMed({ ...m, frequency: 'weekly' }).length, 1);
  assert.equal(projectMed({ ...m, frequency: 'every_other_day' }).length, 2);
});
test('scheduled wall times remain consistent across daylight saving transition', () => {
  const m = { ...baseMed(), start_date: '2026-03-07', end_date: '2026-03-09', schedule_times: ['08:00'] };
  const result = project([m], Date.parse('2026-03-07'), Date.parse('2026-03-10'), 'UTC', 0);
  assert.deepEqual(result.map(e => e.start_time), ['2026-03-07T13:00:00.000Z', '2026-03-08T12:00:00.000Z', '2026-03-09T12:00:00.000Z']);
});
test('calendar merges owned medications with appointments, filters, reloads, and keeps logs unchanged', async () => {
  const m = await db.create('Medication', { ...baseMed(), user_id: user.user_id });
  await db.create('Medication', { ...baseMed(), user_id: 'other' });
  const log = await db.create('DoseLog', { user_id: user.user_id, medication_id: m.id, dose_status: 'taken' });
  const q = { startDate: '2099-06-10', endDate: '2099-06-12', timeZone: 'America/New_York' };
  const first = await calendar.list(q, user);
  assert.equal(first.events.length, 4);
  assert.deepEqual(await calendar.list(q, user), first);
  assert.equal((await calendar.list({ ...q, category: 'appointment' }, user)).events.length, 0);
  await db.save(m, { status: 'discontinued' });
  assert.equal((await calendar.list(q, user)).events.length, 0);
  assert.equal(rows.find(r => r.id === log.id).get('dose_status'), 'taken');
});
