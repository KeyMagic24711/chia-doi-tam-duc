# Chia đội – Tâm Đức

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
