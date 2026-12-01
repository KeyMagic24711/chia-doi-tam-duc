# Chia đội – Tâm Đức

## 🔍 Công khai cách chia đội
- **Số ngẫu nhiên mật mã:** lấy từ bộ sinh số ngẫu nhiên mật mã (`crypto.getRandomValues`) của máy chủ Cloudflare, loại dùng trong bảo mật, không ai đoán trước được; có loại bỏ sai lệch khi lấy số trong khoảng. ([`randInt`](https://github.com/KeyMagic24711/chia-doi-tam-duc/blob/main/src/index.js#L42-L48))
- **Xáo trộn Fisher–Yates:** thuật toán đã được kiểm chứng, mỗi người có khả năng vào đội nào cũng như nhau. ([`shuffle`](https://github.com/KeyMagic24711/chia-doi-tam-duc/blob/main/src/index.js#L49-L56))
- **Chia đều:** đội trưởng được xếp trước; những người còn lại xáo trộn rồi chia sao cho các đội chênh nhau tối đa 1 người; đội nào được thêm 1 người cũng do máy chọn ngẫu nhiên. ([`splitTeams`](https://github.com/KeyMagic24711/chia-doi-tam-duc/blob/main/src/index.js#L210-L229))

Ai biết lập trình đều có thể mở các đoạn code trên để kiểm tra.

Ứng dụng web chia đội / quay số ngẫu nhiên cho sự kiện của Công ty Cổ phần Cung ứng Nhân lực Tâm Đức.

Trang đang chạy: https://event.tamduchanoi.com

Bản này tương ứng worker Cloudflare đang live, phiên bản `a2b436bc-6cde-4729-91f2-146f11063a11`.

## Công nghệ

- [Cloudflare Workers](https://developers.cloudflare.com/workers/)
- [Durable Objects](https://developers.cloudflare.com/durable-objects/) (mỗi phòng một instance; SQLite)
- Giao diện HTML/CSS/JS thuần (`src/page.html`)

## Chạy local

```bash
npm install
npx wrangler dev --local
# http://localhost:8787
```

Lần đầu vào `/login` để đặt mật khẩu tài khoản `admin`.

## Deploy

Cần tài khoản Cloudflare (gói Workers Free dùng được).

```bash
npx wrangler login
npx wrangler secret put CHIADOI_ADMIN_PASSWORD
npx wrangler deploy
```

Không commit mật khẩu. Đặt secret `CHIADOI_ADMIN_PASSWORD` trên Cloudflare, không ghi vào file.

Sau khi deploy, Worker thường có dạng `https://chia-doi.<tài-khoản>.workers.dev`. Trang sự kiện công khai: https://event.tamduchanoi.com

## Không có trong repo

- Danh sách nhân sự / bản đồ văn phòng (dữ liệu sự kiện, không phải mã nguồn)
- Ảnh chụp màn hình có tên người
- File nhạc: bài người dùng cung cấp, và `/audio/melodica.mp3` (chưa rõ có được phân phối lại hay không). Muốn có nhạc lúc quay số, tự thêm `public/audio/melodica.mp3`.
- Secret, `.env`, `.dev.vars`, trạng thái `.wrangler`
