# Cờ Vua 3D — chơi online

Chơi với máy, hoặc tạo phòng rồi gửi mã 6 chữ số cho bạn. Một máy chủ Node vừa phát trang vừa làm trọng tài.

## Trong thư mục này có gì

| Tệp | Việc |
|---|---|
| `server.js` | Máy chủ: phát trang, giữ thế cờ, đồng hồ, kết quả, tỷ số |
| `public/index.html` | Toàn bộ game |
| `public/rules.js` | Luật cờ, máy chủ và trình duyệt dùng chung |
| `package.json`, `package-lock.json` | Thư viện, đã ghim phiên bản |
| `.node-version` | Phiên bản Node mà Render sẽ dùng (22, được hỗ trợ đến hết tháng 4/2027) |
| `render.yaml` | Cấu hình cho Render (chỉ dùng khi tạo bằng Blueprint) |
| `.gitignore` | Những thứ không đưa lên GitHub |
| `tests/` | Kiểm thử tự động |

## Chạy trên máy của bạn

1. Cài Node.js bản 20 trở lên từ <https://nodejs.org> (chọn bản LTS).
2. Mở cửa sổ dòng lệnh **trong thư mục này**. Trên Windows: mở thư mục, bấm vào thanh địa chỉ, gõ `cmd`, nhấn Enter.
3. Gõ lần lượt:

   ```
   npm install
   npm start
   ```

4. Mở <http://localhost:3000> ở hai cửa sổ trình duyệt để tự chơi thử. Tắt máy chủ bằng `Ctrl + C`.

Mở thẳng tệp `index.html` bằng cách bấm đúp thì **không** chạy được, phải chạy qua máy chủ.

## Đưa lên mạng bằng Render

### Bước 1: đưa mã lên GitHub

1. Tạo tài khoản tại <https://github.com>.
2. Bấm **+** ở góc trên bên phải, chọn **New repository**. Đặt tên, ví dụ `co-vua-3d`, chọn **Public** hoặc **Private**, rồi bấm **Create repository**.
3. Ở trang vừa hiện ra, bấm dòng **uploading an existing file**.
4. Kéo thả **mọi thứ bên trong** thư mục này vào trang web, **trừ `node_modules`** (nếu có). Phải thấy `server.js` và `package.json` nằm ở ngoài cùng, không nằm trong một thư mục con.
5. Bấm **Commit changes**.

`.gitignore` và `.node-version` bắt đầu bằng dấu chấm nên có thể bị ẩn. Trên macOS, nhấn `Cmd + Shift + .` trong cửa sổ chọn tệp để thấy. Thiếu `.node-version` thì Render vẫn chạy nhưng dùng phiên bản Node khác với bản đã thử.

### Bước 2: tạo Web Service

1. Đăng ký tại <https://render.com> (đăng nhập bằng GitHub cho tiện).
2. Trong Dashboard, bấm **+ New** ở góc trên bên phải, chọn **Web Service**.
3. Chọn repo `co-vua-3d` rồi bấm **Connect**. Nếu chưa thấy repo, cấp quyền cho Render truy cập GitHub.
4. Điền:

   | Ô | Giá trị |
   |---|---|
   | Branch | `main` |
   | Root Directory | để trống |
   | Language | `Node` |
   | Region | **Singapore** (gần Việt Nam nhất; tạo xong không đổi được) |
   | Build Command | `npm install` |
   | Start Command | `npm start` |
   | Compute / Instance Type | **Free** |

5. Bấm **Deploy** và đợi trạng thái chuyển sang **Live**.
6. Vào **Settings**, tìm **Health Checks**, bấm **Edit**, điền `/health` rồi **Save Changes**.
7. Mở địa chỉ dạng `https://ten-cua-ban.onrender.com` và gửi cho bạn bè.

Không cần khai báo cổng hay biến môi trường: máy chủ tự nghe cổng Render cấp, trang tự dùng `wss://`.

**Cách khác:** bấm **+ New → Blueprint** và chọn repo. Render đọc `render.yaml` và điền sẵn mọi ô ở trên, kể cả health check.

### Cập nhật game

Đưa tệp mới lên GitHub (**Add file → Upload files**). Render tự deploy lại.

## Những giới hạn cần biết

Theo [tài liệu gói miễn phí của Render](https://render.com/docs/free), đọc ngày 31/12/2026:

- **Ngủ khi không dùng.** Sau 15 phút không có lượt truy cập hay tin WebSocket nào, máy chủ tắt. Lần vào tiếp theo phải đợi khoảng **1 phút**.
  - Mở trang mới: Render hiện trang chờ của họ trước, rồi mới đến game.
  - Đã mở sẵn trang: game hiện "Đang đánh thức máy chủ..." và tự nối lại.
  - Đang ở trong phòng thì trang gửi tín hiệu đều đặn nên máy chủ không ngủ.
- **Deploy, restart hoặc ngủ đều làm mất mọi phòng và tỷ số**, vì phòng chỉ nằm trong bộ nhớ. Người đang chơi sẽ thấy "Phòng không còn". Đừng cập nhật game khi đang có người chơi.
- Render **có thể khởi động lại** dịch vụ miễn phí bất cứ lúc nào.
- Mỗi tài khoản có **750 giờ máy chủ miễn phí mỗi tháng**. Lượng dữ liệu gửi ra cũng có hạn mức.
- **Chỉ chạy 1 instance.** Nếu chạy hai, hai người có thể rơi vào hai máy khác nhau và không tìm thấy phòng.

## Bảo vệ cơ bản đã có

- Mỗi tin tối đa 2 KB, đúng loại và đúng kiểu; gửi quá nhanh hoặc gửi rác thì bị ngắt.
- Mỗi địa chỉ: tối đa 20 kết nối, 10 lần thử mã phòng sai và 30 lần tạo phòng trong 10 phút. Người dùng chung một mạng (quán net, công ty) dùng chung các hạn mức này.
- Trên Render, địa chỉ người chơi được lấy từ header `CF-Connecting-IP`. Ở nơi khác, máy chủ dùng địa chỉ kết nối.
- Tên người chơi luôn hiện dưới dạng chữ, không bao giờ thành HTML.

## Kiểm thử tự động

```
npm test
```

Dựng máy chủ thật và cho các client WebSocket chơi với nhau.

Kiểm thử giao diện bằng hai cửa sổ Chromium (không bắt buộc, cần tải thêm khoảng vài trăm MB):

```
npm install --no-save playwright
npx playwright install chromium
npm run test:browser
```

## Gặp lỗi

| Hiện tượng | Cách xử lý |
|---|---|
| Deploy báo lỗi không tìm thấy `package.json` | Tệp đang nằm trong thư mục con trên GitHub. Đưa lại cho đúng, hoặc điền tên thư mục đó vào **Root Directory** |
| Màn hình kẹt ở "Đang tải bàn cờ…" | Máy không tải được thư viện từ `cdn.jsdelivr.net`; kiểm tra mạng, dùng Chrome hoặc Edge mới |
| "Đang đánh thức máy chủ..." quá 2 phút | Xem tab **Logs** của dịch vụ trên Render |
