# Search Việc: deploy lên Vercel

## Trong gói có gì
```
searchviec-vercel/
├─ index.html      toàn bộ app (giao diện + chấm điểm + theo dõi), chạy được một mình
├─ api/index.js    máy chủ tìm tin thật + đọc tin từ link + AI (Vercel Edge Function)
├─ vercel.json     chuyển /api/search, /api/scan… vào api/index.js
└─ package.json    khai báo dự án (không cần cài gì)
```

## Hai mức chạy
| Deploy | App làm được |
|---|---|
| Chỉ `index.html` | Hồ sơ, chấm điểm nhanh, theo dõi, mẫu CV và thư. Tự đọc tin từ các trang remote quốc tế cho phép (Remotive, RemoteOK, Jobicy, Himalayas). Mở kết quả thật trên 15 trang Việt Nam và quốc tế. VietnamWorks, TopDev, LinkedIn hiện nhãn “cần file api”. |
| Đủ 4 file (khuyên dùng) | Thêm: đọc trực tiếp VietnamWorks, TopDev, LinkedIn; đọc tin từ link bất kỳ; AI chấm 5 yếu tố, viết CV, thư, luyện phỏng vấn. |

Lý do: trình duyệt không cho một trang web tự đọc dữ liệu của trang khác. File `api/index.js` chạy trên máy chủ Vercel nên đọc được.

## Cách 1: GitHub + Vercel (làm được trên iPhone)
1. github.com → **New repository** → tên `searchviec` → **Create repository**.
2. **uploading an existing file** → chọn `index.html`, `vercel.json`, `package.json` → **Commit changes**.
3. **Add file → Create new file** → ô tên gõ `api/index.js` (gõ dấu `/` là GitHub tự tạo thư mục `api`) → dán toàn bộ nội dung file `index.js` → **Commit changes**. GitHub trên điện thoại không upload được thư mục, nên bước này phải làm bằng Create new file.
4. vercel.com → đăng nhập bằng GitHub → **Add New… → Project** → **Import** repo `searchviec`.
5. Framework Preset: **Other**. Không cần Build Command → **Deploy**.
6. Mở `https://searchviec-<...>.vercel.app`. Góc trên hiện **“Đọc tin trực tiếp”** là chạy đủ.

Lần sau muốn cập nhật: sửa hoặc thay file trên GitHub, Vercel tự deploy lại.

## Cách 2: từ máy tính có Node.js
```
cd searchviec-vercel
npx vercel --prod
```

## Bật AI
Vercel → Project → **Settings → Environment Variables**, thêm 3 biến rồi **Deployments → Redeploy**:

| Tên | Giá trị |
|---|---|
| `LLM_BASE_URL` | Địa chỉ API tương thích OpenAI của nhà cung cấp, ví dụ Groq `https://api.groq.com/openai/v1`, OpenRouter `https://openrouter.ai/api/v1`, Google Gemini `https://generativelanguage.googleapis.com/v1beta/openai` |
| `LLM_API_KEY` | API key lấy từ trang của nhà cung cấp đó |
| `LLM_MODEL` | Tên model, chép đúng từ danh sách model của nhà cung cấp (tên model thay đổi theo thời gian) |

Chưa bật AI thì app vẫn chạy, các nút AI dùng mẫu soạn sẵn.

## Sửa lỗi “cần file api” (VietnamWorks, TopDev, LinkedIn)
Nhãn này nghĩa là trang không gọi được máy chủ `/api`. Ô vàng trong mục Search ghi rõ lý do. Kiểm tra theo thứ tự:
1. **Repo GitHub có đúng cấu trúc không.** Trang chính của repo phải thấy cùng lúc: thư mục `api`, `index.html`, `package.json`, `vercel.json`. Bấm vào `api` phải thấy `index.js`.
   - Thiếu thư mục `api`: **Add file → Create new file** → gõ tên `api/index.js` → dán toàn bộ nội dung file `index.js` → **Commit changes**.
   - Lỡ upload `index.js` ra thư mục gốc: xoá file đó, rồi tạo lại đúng chỗ như trên.
2. **Các file nằm trong thư mục con** (ví dụ `searchviec-vercel/`): Vercel → **Settings → Build and Deployment → Root Directory** → chọn thư mục đó → **Save**.
3. **Deploy lại**: Vercel → **Deployments** → bấm ⋯ ở bản mới nhất → **Redeploy**.
4. Mở `https://<trang-của-bạn>/api/health`:
   - Thấy `{"ok":true,...}` → tải lại app, nhãn đổi thành số tin.
   - Thấy `404 NOT_FOUND` → Vercel vẫn chưa thấy file `api/index.js`, làm lại bước 1 hoặc 2.
   - Thấy `500` hoặc `FUNCTION_INVOCATION_FAILED` → Vercel → **Logs**, chụp màn hình lỗi gửi Claude.

## Kiểm tra sau khi deploy
- `https://<trang-của-bạn>/api/health` → thấy `"ok":true` (và `"ai":true` nếu đã thêm biến AI).
- `https://<trang-của-bạn>/api/search?src=vnw&q=frontend` → thấy danh sách `items`.
- Trong app, mỗi nguồn có nhãn số tin hoặc “lỗi”. Giữ ngón tay hoặc rê chuột lên nhãn lỗi để xem lý do.

## Cần biết
- Hồ sơ, tin đã lưu, bảng theo dõi nằm trong trình duyệt (localStorage), không lên máy chủ.
- Nguồn nào đổi cấu trúc hoặc chặn máy chủ Vercel thì chỉ nhãn nguồn đó báo lỗi, các nguồn khác vẫn chạy. LinkedIn đôi khi giới hạn lượt gọi (lỗi 429), đợi vài phút rồi tìm lại.
- Gói Hobby miễn phí của Vercel dành cho dự án cá nhân, phi thương mại.
- Muốn chạy trên Cloudflare thay vì Vercel: dùng file `worker.js` (gói searchviec-deploy.zip), cùng giao diện và chức năng.
