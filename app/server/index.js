import {createServer} from 'node:http';
import {fileURLToPath} from 'node:url';
import {db} from './db.js';

const send = (response, status, body) => {
  response.writeHead(status, {'content-type': 'application/json; charset=utf-8'});
  response.end(JSON.stringify(body));
};

const readJson = async (request) => {
  let raw = '';
  for await (const chunk of request) raw += chunk;
  return JSON.parse(raw);
};

const BOOKING_SELECT = `
  SELECT b.id, b.room_id AS roomId, r.name AS roomName, b.owner, b.title,
         b.date, b.start_time AS startTime, b.end_time AS endTime
  FROM bookings b
  JOIN rooms r ON r.id = b.room_id
`;

export function createAppServer(database = db) {
  return createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (request.method === 'GET' && url.pathname === '/api/rooms') {
      return send(response, 200, database.prepare('SELECT * FROM rooms').all());
    }
    if (request.method === 'GET' && url.pathname === '/api/bookings') {
      const owner = url.searchParams.get('owner');
      const rows = owner
        ? database
            .prepare(`${BOOKING_SELECT} WHERE b.owner = ? AND b.cancelled_at IS NULL ORDER BY b.date ASC, b.start_time ASC`)
            .all(owner)
        : database
            .prepare(`${BOOKING_SELECT} WHERE b.cancelled_at IS NULL ORDER BY b.date ASC, b.start_time ASC`)
            .all();
      return send(response, 200, rows);
    }
    if (request.method === 'POST' && url.pathname === '/api/bookings') {
      let body;
      try {
        body = await readJson(request);
      } catch {
        return send(response, 400, {error: 'Thông tin chưa hợp lệ'});
      }
      const {roomId, owner, title, date, startTime, endTime} = body || {};
      if (!roomId || !owner || !title || !date || !startTime || !endTime || endTime <= startTime) {
        return send(response, 400, {error: 'Thông tin chưa hợp lệ'});
      }
      const clash = database
        .prepare(
          'SELECT id FROM bookings WHERE room_id = ? AND date = ? AND start_time < ? AND end_time > ? AND cancelled_at IS NULL',
        )
        .get(roomId, date, endTime, startTime);
      if (clash) return send(response, 409, {error: 'Phòng đã có người đặt trong giờ này'});
      const result = database
        .prepare('INSERT INTO bookings (room_id, owner, title, date, start_time, end_time) VALUES (?, ?, ?, ?, ?, ?)')
        .run(roomId, owner, title, date, startTime, endTime);
      return send(response, 201, {ok: true, id: Number(result.lastInsertRowid)});
    }
    const cancelMatch = url.pathname.match(/^\/api\/bookings\/(\d+)\/cancel$/);
    if (request.method === 'PATCH' && cancelMatch) {
      const id = Number(cancelMatch[1]);
      const booking = database.prepare('SELECT id, cancelled_at FROM bookings WHERE id = ?').get(id);
      if (!booking) {
        return send(response, 404, {error: 'Không tìm thấy lịch đặt phòng'});
      }
      if (booking.cancelled_at !== null) {
        return send(response, 409, {error: 'Lịch đặt phòng đã bị hủy trước đó'});
      }
      const cancelledAt = new Date().toISOString();
      database.prepare('UPDATE bookings SET cancelled_at = ? WHERE id = ? AND cancelled_at IS NULL').run(cancelledAt, id);
      return send(response, 200, {ok: true, id, cancelledAt});
    }
    return send(response, 404, {error: 'Không tìm thấy'});
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  createAppServer().listen(5191, () => console.log('API: http://localhost:5191'));
}
