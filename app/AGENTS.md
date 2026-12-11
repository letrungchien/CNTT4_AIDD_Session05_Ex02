# Quy ước kỹ thuật & nghiệp vụ – Meeting Room Booking (Ex02)

Tài liệu này định nghĩa các quy tắc nghiệp vụ cụ thể, bắt buộc và có thể kiểm chứng bằng dữ liệu cho dự án đặt phòng họp.

## 1. Cấu trúc dữ liệu (`server/db.js`)

- Bảng `bookings` bắt buộc có cột `cancelled_at TEXT` (mặc định `NULL`).
  - `cancelled_at IS NULL`: booking đang hoạt động (active).
  - `cancelled_at IS NOT NULL`: booking đã bị hủy, giá trị là chuỗi thời điểm hủy theo chuẩn ISO-8601 UTC (ví dụ `2026-12-11T08:30:00.000Z` từ `new Date().toISOString()`).
- Khi khởi động server với tệp `server/data.db` đã tạo trước đó chưa có cột `cancelled_at`, phải tự động kiểm tra `PRAGMA table_info(bookings)` và chạy `ALTER TABLE bookings ADD COLUMN cancelled_at TEXT` để bảo toàn toàn bộ dữ liệu cũ, không xóa bảng hay tạo lại database.

## 2. Quy tắc nghiệp vụ hủy booking (Soft Cancel)

1. **Không xóa bản ghi database:**
   - Tuyệt đối không dùng câu lệnh `DELETE FROM bookings` khi hủy lịch.
   - Bản ghi booking bị hủy phải còn nguyên trong bảng `bookings` với đầy đủ `id`, `room_id`, `owner`, `title`, `date`, `start_time`, `end_time` và cột `cancelled_at` khác `NULL`.
2. **Endpoint hủy booking:**
   - API hủy là `PATCH /api/bookings/:id/cancel`.
   - Không sử dụng `DELETE /api/bookings/:id` để xóa cứng bản ghi.
   - Frontend (`src/MyBookings.jsx`) phải gọi `PATCH /api/bookings/${id}/cancel` khi người dùng xác nhận hủy.
3. **Xử lý trạng thái & lỗi của `PATCH /api/bookings/:id/cancel`:**
   - Booking tồn tại và `cancelled_at IS NULL`: cập nhật `cancelled_at = new Date().toISOString()`, trả về HTTP `200` kèm JSON chứa `{ ok: true, id, cancelledAt }` (hoặc bản ghi đã cập nhật).
   - Booking không tồn tại: trả về HTTP `404` kèm JSON `{ "error": "Không tìm thấy lịch đặt phòng" }`.
   - Booking đã bị hủy trước đó (`cancelled_at IS NOT NULL`): không ghi đè `cancelled_at`, trả về HTTP `409` kèm JSON `{ "error": "Lịch đặt phòng đã bị hủy trước đó" }`.
4. **Danh sách booking đang hoạt động (`GET /api/bookings`):**
   - Chỉ trả về các booking có `cancelled_at IS NULL` (áp dụng cho cả `GET /api/bookings` và `GET /api/bookings?owner=...`).
   - Booking đã hủy không được xuất hiện trong phản hồi API danh sách hoạt động cũng như trên màn hình "Lịch của tôi".
5. **Đặt lại khung giờ đã hủy (`POST /api/bookings`):**
   - Truy vấn kiểm tra trùng lịch phải lọc thêm điều kiện `AND cancelled_at IS NULL`:
     ```sql
     SELECT id FROM bookings
     WHERE room_id = ? AND date = ? AND start_time < ? AND end_time > ? AND cancelled_at IS NULL
     ```
   - Sau khi hủy một booking, người dùng (hoặc người khác) phải đặt lại được đúng phòng, ngày và khung giờ đó với HTTP `201` và tạo ra một bản ghi mới trong bảng `bookings`.

## 3. Quy ước giao diện & công nghệ

- Giữ nguyên stack hiện có: Node.js 22 (`node:http`, `node:sqlite`), React 19, Vite 7.
- Port mặc định: API `http://localhost:5191`, Web `http://localhost:5190`.
- Không sửa các phần không liên quan ngoài phạm vi hủy booking và kiểm thử.
- Không commit `server/data.db`, `node_modules/`, hoặc thông tin nhạy cảm lên Git.

## 4. Hướng dẫn kiểm thử bắt buộc

Phải kiểm thử bằng cả automated test (sử dụng `node --test` hoặc script kiểm thử tự động) và kiểm thử thực tế với dữ liệu trong SQLite:

1. **Kịch bản 1 – Hủy booking thành công:**
   - Tạo booking mẫu qua `POST /api/bookings` (ví dụ: `roomId: 1`, `owner: "Nam"`, `title: "Họp kiểm thử"`, `date: "2026-12-16"`, `startTime: "10:00"`, `endTime: "11:00"`).
   - Gọi `PATCH /api/bookings/<id>/cancel` → kỳ vọng HTTP `200`.
   - Xác minh trong database: bản ghi `<id>` vẫn tồn tại và `cancelled_at` là chuỗi ISO-8601 khác `NULL`.
2. **Kịch bản 2 – Booking đã hủy không xuất hiện trong danh sách hoạt động:**
   - Gọi `GET /api/bookings` và `GET /api/bookings?owner=Nam` → kỳ vọng không chứa booking `<id>`.
   - Mở giao diện `http://localhost:5190` → tab "Lịch của tôi" không hiển thị booking đã hủy.
3. **Kịch bản 3 – Đặt lại khung giờ đã hủy:**
   - Gọi `POST /api/bookings` với đúng `roomId`, `date`, `startTime`, `endTime` của booking vừa hủy → kỳ vọng HTTP `201`.
   - Xác minh trong database: có cả bản ghi cũ (`cancelled_at` khác `NULL`) và bản ghi mới (`cancelled_at` là `NULL`).
4. **Kịch bản 4 – Xử lý lỗi biên:**
   - Gọi `PATCH /api/bookings/<id_da_huy>/cancel` lần 2 → kỳ vọng HTTP `409`, giá trị `cancelled_at` cũ không đổi.
   - Gọi `PATCH /api/bookings/999999/cancel` → kỳ vọng HTTP `404`.

## 5. Lệnh chạy và xác minh dữ liệu

```bash
# Chạy API server (terminal 1)
npm run server

# Chạy frontend (terminal 2, http://localhost:5190)
npm run dev

# Kiểm tra toàn bộ bảng bookings trong SQLite (gồm cả cột cancelled_at)
npm run show:bookings
```

Dữ liệu đầu ra của `npm run show:bookings` phải hiển thị cột `cancelled_at`, chứng minh bản ghi đã hủy vẫn còn trong database và không bị xóa mất.
