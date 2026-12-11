import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {initDb} from './db.js';
import {createAppServer} from './index.js';

const ISO_UTC_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

async function startTestContext() {
  const dir = mkdtempSync(join(tmpdir(), 'booking-test-'));
  const dbPath = join(dir, 'test.db');
  const database = initDb(dbPath);
  const server = createAppServer(database);

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const {port} = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const cleanup = async () => {
    await new Promise((resolve) => server.close(resolve));
    database.close();
    rmSync(dir, {recursive: true, force: true});
  };

  return {database, baseUrl, cleanup};
}

test('Migrates legacy database without cancelled_at column while preserving data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'booking-migration-'));
  const dbPath = join(dir, 'legacy.db');
  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec(`
    CREATE TABLE rooms (id INTEGER PRIMARY KEY, name TEXT NOT NULL, capacity INTEGER NOT NULL);
    CREATE TABLE bookings (
      id INTEGER PRIMARY KEY, room_id INTEGER NOT NULL REFERENCES rooms(id), owner TEXT NOT NULL,
      title TEXT NOT NULL, date TEXT NOT NULL, start_time TEXT NOT NULL, end_time TEXT NOT NULL
    );
    INSERT INTO rooms (id, name, capacity) VALUES (1, 'Phòng Sen', 6);
    INSERT INTO bookings (id, room_id, owner, title, date, start_time, end_time)
    VALUES (10, 1, 'Nam', 'Lịch cũ trước migration', '2026-12-14', '09:00', '10:00');
  `);
  legacyDb.close();

  const migratedDb = initDb(dbPath);
  try {
    const columns = migratedDb.prepare('PRAGMA table_info(bookings)').all();
    assert.ok(columns.some((col) => col.name === 'cancelled_at'), 'cancelled_at column should be added');

    const row = migratedDb.prepare('SELECT * FROM bookings WHERE id = 10').get();
    assert.ok(row, 'existing booking row should be preserved');
    assert.equal(row.title, 'Lịch cũ trước migration');
    assert.equal(row.cancelled_at, null);
  } finally {
    migratedDb.close();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('Soft cancel preserves booking history, hides from active list, allows re-booking, and handles edge cases', async () => {
  const {database, baseUrl, cleanup} = await startTestContext();

  try {
    // Kịch bản 1: Tạo booking mẫu và hủy thành công
    const createRes = await fetch(`${baseUrl}/api/bookings`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        roomId: 1,
        owner: 'Nam',
        title: 'Họp kiểm thử',
        date: '2026-12-16',
        startTime: '10:00',
        endTime: '11:00',
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.ok, true);
    assert.equal(typeof created.id, 'number');

    const cancelRes = await fetch(`${baseUrl}/api/bookings/${created.id}/cancel`, {
      method: 'PATCH',
    });
    assert.equal(cancelRes.status, 200);
    const cancelledPayload = await cancelRes.json();
    assert.equal(cancelledPayload.ok, true);
    assert.equal(cancelledPayload.id, created.id);
    assert.match(cancelledPayload.cancelledAt, ISO_UTC_REGEX);

    const dbRowAfterCancel = database.prepare('SELECT * FROM bookings WHERE id = ?').get(created.id);
    assert.ok(dbRowAfterCancel, 'cancelled booking must remain in database');
    assert.equal(dbRowAfterCancel.title, 'Họp kiểm thử');
    assert.equal(dbRowAfterCancel.cancelled_at, cancelledPayload.cancelledAt);

    // Kịch bản 2: Booking đã hủy không xuất hiện trong danh sách hoạt động
    const allActiveRes = await fetch(`${baseUrl}/api/bookings`);
    assert.equal(allActiveRes.status, 200);
    const allActive = await allActiveRes.json();
    assert.ok(!allActive.some((b) => b.id === created.id), 'GET /api/bookings must exclude cancelled booking');

    const ownerActiveRes = await fetch(`${baseUrl}/api/bookings?owner=Nam`);
    assert.equal(ownerActiveRes.status, 200);
    const ownerActive = await ownerActiveRes.json();
    assert.ok(!ownerActive.some((b) => b.id === created.id), 'GET /api/bookings?owner=Nam must exclude cancelled booking');

    // Kịch bản 3: Đặt lại đúng khung giờ đã hủy
    const rebookRes = await fetch(`${baseUrl}/api/bookings`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        roomId: 1,
        owner: 'Nam',
        title: 'Họp kiểm thử (đặt lại)',
        date: '2026-12-16',
        startTime: '10:00',
        endTime: '11:00',
      }),
    });
    assert.equal(rebookRes.status, 201);
    const rebooked = await rebookRes.json();
    assert.equal(rebooked.ok, true);
    assert.notEqual(rebooked.id, created.id);

    const slotRows = database
      .prepare('SELECT * FROM bookings WHERE room_id = 1 AND date = ? AND start_time = ? AND end_time = ? ORDER BY id ASC')
      .all('2026-12-16', '10:00', '11:00');
    assert.equal(slotRows.length, 2);
    assert.equal(slotRows[0].id, created.id);
    assert.equal(slotRows[0].cancelled_at, cancelledPayload.cancelledAt);
    assert.equal(slotRows[1].id, rebooked.id);
    assert.equal(slotRows[1].cancelled_at, null);

    // Đặt trùng với booking đang hoạt động vẫn phải trả 409
    const clashRes = await fetch(`${baseUrl}/api/bookings`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        roomId: 1,
        owner: 'Hà',
        title: 'Trùng lịch',
        date: '2026-12-16',
        startTime: '10:00',
        endTime: '11:00',
      }),
    });
    assert.equal(clashRes.status, 409);

    // Kịch bản 4: Xử lý lỗi biên
    const secondCancelRes = await fetch(`${baseUrl}/api/bookings/${created.id}/cancel`, {
      method: 'PATCH',
    });
    assert.equal(secondCancelRes.status, 409);
    const secondCancelBody = await secondCancelRes.json();
    assert.equal(secondCancelBody.error, 'Lịch đặt phòng đã bị hủy trước đó');

    const dbRowAfterSecondCancel = database.prepare('SELECT cancelled_at FROM bookings WHERE id = ?').get(created.id);
    assert.equal(
      dbRowAfterSecondCancel.cancelled_at,
      cancelledPayload.cancelledAt,
      'cancelled_at must not be overwritten on repeated cancel',
    );

    const notFoundRes = await fetch(`${baseUrl}/api/bookings/999999/cancel`, {
      method: 'PATCH',
    });
    assert.equal(notFoundRes.status, 404);
    const notFoundBody = await notFoundRes.json();
    assert.equal(notFoundBody.error, 'Không tìm thấy lịch đặt phòng');

    // Không hỗ trợ DELETE cứng
    const deleteRes = await fetch(`${baseUrl}/api/bookings/${rebooked.id}`, {
      method: 'DELETE',
    });
    assert.equal(deleteRes.status, 404);
    const stillExists = database.prepare('SELECT id FROM bookings WHERE id = ?').get(rebooked.id);
    assert.ok(stillExists, 'DELETE endpoint must not delete booking');
  } finally {
    await cleanup();
  }
});
