// Run from web with a disposable local PostgreSQL schema and TEST_DATABASE_URL.
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
const url = new URL(process.env.TEST_DATABASE_URL);
assert.equal(url.hostname, 'localhost');
process.env.DATABASE_URL = url.href;
const bundle = await build({
  stdin: {
    contents: "export * from './handlers/lib/visit-write'; export * from './handlers/lib/db'",
    resolveDir: process.cwd(),
  },
  platform: 'node',
  packages: 'external',
  bundle: true,
  write: false,
  format: 'cjs',
});
const mod = {};
new Function('require', 'module', bundle.outputFiles[0].text)(createRequire(import.meta.url), mod);
const { prisma, writeVisit, legacyAddition, VisitConflict } = mod.exports;
const uid = randomUUID();
const created = { created_by: uid };
try {
  await prisma.user.create({ data: { id: uid, email: 'mock@example.test' } });
  const store = await prisma.store.create({ data: { name: 'Test', ...created } });
  const business = await prisma.business.create({ data: { name: 'Test', ...created, store_id: store.id } });
  const contact = await prisma.contact.create({
    data: { ...created, store_id: store.id, contact_id: randomUUID(), business_id: business.id },
  });
  const save = (change, legacy = false) => writeVisit(contact.id, uid, change, {}, legacy);
  const latest = {
    id: randomUUID(),
    note: 'Second',
    date: '2026-12-11T17:00:00Z',
    donation: { dozenBundtinis: 2 },
  };
  const older = { ...latest, id: randomUUID(), note: 'First', date: '2026-12-11T14:00:00Z' };
  const add = (visit) => save({ action: 'add', visit });
  const cadence = await prisma.followUpCadence.create({
    data: { contact_id: contact.id, every_days: 7, created_by: uid, assignee: randomUUID() },
  });
  // Deliberately invalid reminder recipient. The visit must roll back too.
  await assert.rejects(add(latest), (e) => e.code === 'P2003');
  assert.equal(await prisma.reachout.count({ where: { contact_id: contact.id } }), 0);
  await prisma.followUpCadence.update({ where: { id: cadence.id }, data: { assignee: null } });
  const results = await Promise.all([add(latest), add(latest)]);
  assert.equal(results.filter((r) => r.isNewReachout).length, 1);
  assert.equal((await add(older)).isNewReachout, false);
  const edit = (before, visit) => save({ action: 'edit', before, visit });
  const newer = { ...latest, note: 'Corrected' };
  await edit(latest, newer);
  await edit(latest, newer);
  await add(latest);
  await assert.rejects(edit(latest, { ...latest, note: 'Stale' }), VisitConflict);
  await edit(latest, { ...latest, donation: { dozenBundtinis: 4 } });
  const legacy = { ...older, id: 'reach-123', createdBy: uid };
  await save(legacyAddition([latest, legacy]), true);
  assert.throws(() => legacyAddition([latest]), VisitConflict);
  const oldNew = legacyAddition([latest, { ...legacy, date: '2026-12-10T09:00:00Z' }]);
  await Promise.all([save(oldNew, true), save(oldNew, true)]);
  const row = await prisma.contact.findUniqueOrThrow({
    where: { id: contact.id },
    include: { reachouts: true },
  });
  assert.equal(row.reachouts.length, 3);
  assert.equal(+row.last_reachout_date, +new Date(latest.date));
  const saved = row.reachouts.find((r) => r.id === latest.id);
  assert.equal(saved.note, 'Corrected');
  assert.equal(saved.dozen_bundtinis, 4);
  const reminders = () =>
    prisma.calendarEvent.count({ where: { contact_id: contact.id, status: 'scheduled' } });
  assert.equal(await reminders(), 1);
  await add({
    ...latest,
    id: randomUUID(),
    date: '2026-12-12T14:00:00Z',
    donation: { dozenBundtinis: 1, noFollowUp: true },
  });
  assert.equal(await reminders(), 0);
  assert.equal(await prisma.followUpCadence.count({ where: { contact_id: contact.id } }), 0);
  console.log(
    'PASS: reminder rollback, cancellation, concurrent replay, delayed visits, repeat edit, conflict, independent edits, legacy writes',
  );
  await prisma.store.delete({ where: { id: store.id } });
  await prisma.user.delete({ where: { id: uid } });
} finally {
  await prisma.$disconnect();
}
