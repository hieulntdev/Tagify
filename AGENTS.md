# AGENTS.md — Tagify Project Rules

## 1. Phạm vi và cấu trúc build

- Áp dụng cho toàn bộ repository Tagify và mọi module. `rootfolder` là thư mục gốc của repository.
- Giữ nguyên logic nghiệp vụ và hành vi ngoài phạm vi yêu cầu. Không đổi kiến trúc, framework hoặc dependency chỉ để đổi vị trí output.
- Kiểm tra tính nhất quán của version theo mục 8 trước khi build. TEST và RELEASE dùng chung source và quy trình đóng gói Tauri.
- Đóng gói trên máy hoặc runner đúng hệ điều hành và kiến trúc đích trong bảng dưới đây, với cả hai sidecar `music-backend` và `metadata-worker` cùng kiến trúc.

| Hệ điều hành | Kiến trúc | Định dạng artifact |
| --- | --- | --- |
| `windows` | `x64` | NSIS `*-setup.exe`, WiX `.msi` |
| `macos` | `arm64` (Apple Silicon) | `.app`, `.dmg` |
| `macos` | `x64` (Intel) | `.app`, `.dmg` |

Cấu trúc chứa artifact đã xác minh, với `1.1.0` làm ví dụ.

```text
<rootfolder>/build/
├── test/
│   ├── windows/x64/1.1.0/
│   └── macos/
│       ├── arm64/1.1.0/
│       └── x64/1.1.0/
└── release/
    ├── windows/x64/1.1.0/
    └── macos/
        ├── arm64/1.1.0/
        └── x64/1.1.0/
```

- Tạo thư mục cho từng đích khi có artifact mới hợp lệ. Giữ tên do Tauri tạo, bao gồm cả tên thư mục bundle `.app`. Không thêm timestamp, `-new`, `-fixed`, `-v2` hoặc `(1)` để phân biệt các lần build.
- Dùng đúng loại gói cho từng đích. Giữ nguyên cấu trúc của `.app` và các thành phần đi kèm. EXE do NSIS tạo là bộ cài và phải giữ hậu tố `-setup.exe`.
- TEST và bản debug phục vụ kiểm thử nội bộ như layout smoke có thể dùng output trung gian mặc định của toolchain. RELEASE dùng thư mục đóng gói riêng trong `build/release/` theo mục 3. Các file trung gian khác như sidecar đang được tạo vẫn do toolchain quản lý.

## 2. TEST BUILD — Build sau mỗi lần cập nhật code

Sau mỗi thay đổi code hoặc cấu hình ảnh hưởng ứng dụng, tạo TEST BUILD từ source mới nhất cho các đích ở mục 1. Nếu user chỉ định hệ điều hành hoặc kiến trúc, áp dụng đúng phạm vi đó. Nếu lượt thực hiện thuộc workflow RELEASE, áp dụng mục 3.

1. Kiểm tra version hiện hành và chạy các kiểm tra phù hợp với thay đổi, ví dụ compile hoặc test liên quan.
2. Dùng lệnh tương ứng từ `README.md`. Trên Windows x64 chạy `npm run build -- --bundles nsis,msi -- --locked`. Trên từng kiến trúc macOS chạy `npm run build -- --bundles app,dmg -- --locked`.
3. Xác minh các gói mới trong thư mục bundle của Tauri, mặc định là `src-tauri/target/release/bundle/`, rồi đưa vào `build/test/<os>/<arch>/<version>/`. Chỉ thay artifact TEST cùng đích và version khi bộ gói mới đã build thành công và được kiểm tra. Bảo vệ các bản RELEASE trong suốt workflow TEST.
4. Kiểm tra khởi chạy với hồ sơ riêng theo mục 4 nếu có môi trường phù hợp. Báo cáo version, artifact và kết quả kiểm tra theo từng đích.
5. Nếu một đích gặp lỗi hoặc thiếu môi trường native phù hợp, hoàn thành các đích còn lại và báo blocker cụ thể. Artifact cũ không được tính vào kết quả lần build hiện tại.

## 3. RELEASE BUILD — Clean source và build bản phát hành

Thực hiện RELEASE BUILD khi user yêu cầu “clean source và build final”, yêu cầu rõ ràng bản final/release hoặc yêu cầu nâng version theo mục 8.4. Workflow này thay thế TEST BUILD cho lượt thực hiện. Mặc định build đủ các đích được hỗ trợ ở mục 1. Nếu user chỉ định đích, áp dụng đúng phạm vi đóng gói đó. Quy định trong `AGENTS.md` về dọn TEST, vị trí gói và hồ sơ thử nghiệm, cũng như ký bản cá nhân, được ưu tiên khi `README.md` hướng dẫn khác.

**Bắt buộc tăng version trước khi build.** Yêu cầu “clean source và build final” tự động bao gồm yêu cầu tăng version, kể cả khi user chỉ định một đích hoặc không nhắc đến version. Nếu source đang ở `1.0.1` và user không chỉ định version đích, phải nâng lên `1.0.2` và lưu gói mới trong thư mục `1.0.2/`. Chỉ giữ version hiện hành khi user yêu cầu rõ ràng giữ nguyên version hoặc build lại đúng version đó.

1. Đối chiếu version hiện hành trong source theo mục 8.5. Xác định version đích một lần cho cả lượt RELEASE theo mục 8.4, cập nhật và kiểm tra lại mọi vị trí theo mục 8.5 trước khi chạy lệnh build đầu tiên. Dùng chung version đích cho mọi hệ điều hành, kiến trúc và lần thử lại trong lượt này. Nếu version chưa đồng bộ hoặc chưa tăng theo yêu cầu, phải sửa trước khi build. Dùng tên thư mục theo mục 8.6.
2. Trước khi build, dọn toàn bộ cây `build/test/`, gồm mọi artifact, file và thư mục do kiểm thử sinh ra ở tất cả hệ điều hành, kiến trúc và version, kể cả khi chỉ build một đích. Chuyển hồ sơ runtime cũ cần giữ ra ngoài cây này theo mục 4 trước khi dọn. Dọn thêm report, screenshot, cache và output build tạm trong phạm vi yêu cầu, gồm các bundle cũ do Tauri tạo trong `src-tauri/target/release/bundle/`. Giữ source, cấu hình, lockfile, tài nguyên, script build và các bản RELEASE hiện có.
3. Tạo thư mục làm việc mới cho từng lượt đóng gói và từng đích bên dưới `build/release/.staging/`. Đặt `CARGO_TARGET_DIR` riêng cho lệnh build thành đường dẫn tuyệt đối đến thư mục đó để Tauri sinh gói final trong vùng `build/release/`. Lấy các gói mới từ thư mục `bundle/` dưới output `release/` mà Tauri báo trong lượt build, bao gồm thư mục target triple nếu có. Lượt RELEASE phải dùng đường dẫn này thay cho `src-tauri/target/release/bundle/`, kể cả các thư mục con `macos/` và `dmg/`. [Cấu hình output của Cargo](https://doc.rust-lang.org/cargo/reference/environment-variables.html)
4. Build mới từ source bằng lệnh native ở mục 2. Tagify dùng cá nhân. Với macOS, dùng cấu hình Tauri mặc định để ký ad-hoc và giữ `hardenedRuntime: false` cho worker nạp Python. Chạy lệnh mà không truyền overlay `src-tauri/tauri.macos.release.conf.json` hay các biến môi trường dành cho chứng chỉ Apple và notarization. Build cá nhân bỏ bước tìm, sử dụng hoặc kiểm tra **Developer ID Application**, cùng với notarization trên macOS và Authenticode trên Windows.
5. Xác minh version, định dạng, kiến trúc, kích thước và hai sidecar của các gói vừa build. Chạy kiểm thử sidecar đóng gói và kiểm tra cài đặt hoặc khởi chạy với profile riêng nếu có môi trường phù hợp. Sau khi xác minh, đưa bộ gói vào đúng `build/release/<os>/<arch>/<version>/`, giữ tên và cấu trúc Tauri tạo. Chỉ thay artifact RELEASE cùng đích và version sau khi bộ gói mới hợp lệ. Giữ các bản RELEASE của version khác, trừ khi user yêu cầu xóa.
6. Khi kết thúc lượt build, kể cả khi lỗi, dọn thư mục làm việc của lượt đó dưới `build/release/.staging/` và xác nhận `build/test/` đã được dọn hết. Báo cáo các gói final mới, kết quả kiểm tra và blocker theo từng đích ở mục 7. Nếu thiếu môi trường native cho một đích, hoàn thành các đích còn lại.

## 4. Dữ liệu ứng dụng và hồ sơ chạy thử

- Giữ vị trí profile hiện có của ứng dụng theo Tauri. Mặc định bản đóng gói dùng `%APPDATA%\com.musicmetadataeditor.tauri` trên Windows và `~/Library/Application Support/com.musicmetadataeditor.tauri` trên macOS. Di chuyển gói build hoặc thay version không đổi đường dẫn profile mặc định.
- Khi kiểm tra khởi chạy bản TEST hoặc RELEASE, đặt `MUSIC_METADATA_DATA_DIR` thành đường dẫn tuyệt đối đến thư mục `data/` dành riêng cho kiểm thử và dùng `MUSIC_METADATA_WEBVIEW_EPHEMERAL=1` khi cần WebView tạm. Đặt hồ sơ thử nghiệm ngoài cây `build/`, ví dụ `~/Library/Application Support/Tagify Build Checks/<arch>/data/` trên macOS hoặc `%LOCALAPPDATA%\Tagify Build Checks\x64\data\` trên Windows.
- Nếu `build/test/` còn hồ sơ runtime từ quy trình cũ, chuyển các hồ sơ cần bảo toàn sang vị trí dành riêng cho kiểm thử trên cùng máy trước khi dọn. Giữ nội dung hồ sơ và xử lý tên trùng trước khi chuyển để bảo vệ dữ liệu tại đích.
- Giữ dữ liệu runtime ngoài bộ cài, `.app`, `.dmg` và thư mục artifact theo version. Không đóng gói, commit, tự sao chép hoặc đồng bộ dữ liệu người dùng giữa các môi trường.
- Tiếp tục sử dụng dữ liệu đã có tại profile được chọn. Nếu không thể truy cập hoặc tạo profile, báo lỗi rõ ràng. Không âm thầm chuyển sang profile khác hoặc làm suy yếu bảo mật lưu trữ.
- Bảo vệ mọi profile và thư mục `data/` khi clean, build, rebuild hoặc thay artifact.

## 5. Quản lý artifact và Git

- Sau khi xác minh, dọn report, screenshot và file chẩn đoán tạm do lượt làm việc tạo ra. Giữ metadata phát hành và dữ liệu runtime.
- `build/test/` và `build/release/` dành cho đầu ra đã đóng gói. Kiểm thử nguồn vẫn nằm trong `tests/`.
- Khi tạo artifact cục bộ, kiểm tra và bổ sung quy tắc ignore cho `/build/test/` và `/build/release/` nếu thiếu. Mặc định không commit gói build hoặc dữ liệu runtime vào Git.

## 6. Bảng quyết định workflow

| Yêu cầu của user | Đầu ra bắt buộc | Thư mục |
| --- | --- | --- |
| Fix bug, cập nhật code hoặc cấu hình ứng dụng | TEST BUILD | `build/test/<os>/<arch>/<version>/` |
| Cập nhật UI hoặc phát triển tính năng | TEST BUILD | `build/test/<os>/<arch>/<version>/` |
| Clean source và build final, hoặc yêu cầu build final/release | Tăng version theo mục 8.4, dọn toàn bộ `build/test/` rồi RELEASE BUILD | `build/release/<os>/<arch>/<version>/` theo version đích |
| Nâng version | RELEASE BUILD sau khi dọn toàn bộ `build/test/` và output tạm | `build/release/<os>/<arch>/<version>/` theo version mới |
| Chỉ phân tích, tư vấn hoặc sửa tài liệu không ảnh hưởng ứng dụng | Không bắt buộc build | — |

Khi một yêu cầu có cả thay đổi code và chỉ định build final, ưu tiên RELEASE BUILD. Chỉ tạo cả hai loại khi user yêu cầu rõ ràng.

## 7. Definition of Done

- [ ] Source thay đổi đúng phạm vi và version nhất quán giữa các cấu hình dự án.
- [ ] Mỗi đích đã build thành công có bộ artifact mới, đúng định dạng, đúng kiến trúc và nằm đúng thư mục workflow.
- [ ] Đã kiểm tra kích thước, cấu trúc gói và sự có mặt của các sidecar. Kết quả hiện tại chỉ tính artifact tạo từ lần build này.
- [ ] Đã kiểm tra cài đặt hoặc khởi chạy và việc tạo hoặc sử dụng profile riêng trên những đích có môi trường phù hợp. Ghi rõ các bước chưa thể kiểm tra.
- [ ] Dữ liệu người dùng được bảo vệ trong quá trình clean, đóng gói và chạy thử.
- [ ] Với RELEASE, đã đối chiếu version trước và sau khi cập nhật theo mục 8.4, ghi cả hai version trong báo cáo và xác minh mọi gói dùng chung version đích.
- [ ] Với RELEASE, đã dọn toàn bộ `build/test/` và thư mục làm việc của lượt build. Gói final hợp lệ nằm trong `build/release/<os>/<arch>/<version>/` với version khớp với source và metadata gói.
- [ ] Đã báo cáo kết quả theo từng đích, bao gồm đường dẫn thực tế và blocker nếu có đích chưa hoàn thành.

Mẫu báo cáo cho từng đích.

```text
Build type: TEST / RELEASE
Version: {version}
Target: {os}/{arch}
Build status: SUCCESS / FAILED / BLOCKED
Output: {đường dẫn artifact mới hoặc N/A}
Runtime data directory: {profile dự kiến hoặc đã xác minh}
Verification: {kiểm tra và kết quả, gồm trạng thái ký nếu áp dụng}
Limitations / Blockers: {mô tả nếu có}
```

## 8. VERSION MANAGEMENT RULES — Quản lý và tăng version

Quy tắc này áp dụng thống nhất cho toàn bộ Tagify và tất cả module, đồng thời được ưu tiên hơn cơ chế tăng version mặc định của Semantic Versioning (SemVer).

### 8.1. Định dạng version

Toàn bộ dự án sử dụng định dạng `MAJOR.MINOR.PATCH`.

- `MAJOR` là số nguyên không âm, có thể có nhiều chữ số.
- `MINOR` là số nguyên từ 0 đến 9.
- `PATCH` là số nguyên từ 0 đến 9.

### 8.2. Cách tăng version tuần tự

- Khi `PATCH < 9`, tăng `PATCH` thêm 1.
- Khi `PATCH = 9` và `MINOR < 9`, đặt `PATCH` về 0 và tăng `MINOR` thêm 1.
- Khi `PATCH = 9` và `MINOR = 9`, đặt `PATCH` và `MINOR` về 0 rồi tăng `MAJOR` thêm 1.

Ví dụ vòng đời của version

```text
1.1.0
1.1.1
1.1.2
...
1.1.8
1.1.9
1.2.0
1.2.1
...
1.2.9
1.3.0
...
1.9.8
1.9.9
2.0.0
2.0.1
...
2.9.9
3.0.0
```

### 8.3. Ví dụ chuyển version hợp lệ và không hợp lệ

| Version hiện tại | Version tiếp theo | Hợp lệ |
| --- | --- | --- |
| `1.1.0` | `1.1.1` | Có |
| `1.1.8` | `1.1.9` | Có |
| `1.1.9` | `1.2.0` | Có |
| `1.8.9` | `1.9.0` | Có |
| `1.9.9` | `2.0.0` | Có |
| `2.9.9` | `3.0.0` | Có |
| `1.1.9` | `1.1.10` | Không |
| `1.9.9` | `1.10.0` | Không |
| `2.1.9` | `2.1.10` | Không |

### 8.4. Chính sách cập nhật version

- Mỗi yêu cầu RELEASE BUILD mới, bao gồm “clean source và build final”, “build final”, “build release” hoặc “nâng version”, mặc định tăng đúng một bước theo mục 8.2. Nếu user yêu cầu cả tăng version và build final trong cùng một lượt, chỉ tăng một lần.
- Nếu user chỉ định version đích hợp lệ theo mục 8.1, dùng version đó. Chỉ build lại version hiện hành khi user yêu cầu rõ ràng giữ nguyên version hoặc build lại đúng version đó.
- Mặc định dùng version hiện hành khi fix bug, cập nhật tính năng hoặc tạo TEST BUILD.
- Không tự ý tăng `MAJOR` hoặc `MINOR` dựa trên mức độ thay đổi của source code.
- Khi người dùng yêu cầu nâng version, áp dụng RELEASE BUILD theo mục 3. Dọn cả artifact còn lại ở thư mục `test/` cũ. Sau khi clean và đồng bộ version, build mới cho các đích trong phạm vi yêu cầu.

### 8.5. Đồng bộ version

Kiểm tra tính nhất quán giữa các cấu hình version đang dùng. Mỗi khi đổi version, rà soát và đồng bộ mọi vị trí dùng version hiện hành của dự án, bao gồm các vị trí sau nếu có.

- Manifest, lockfile và cấu hình ứng dụng như `package.json`, `package-lock.json`, `Cargo.toml`, `Cargo.lock` và `tauri.conf.json`.
- Tài liệu như `README.md` và `CHANGELOG.md`.
- Metadata của ứng dụng, hộp thoại About và nhãn version trong UI.
- Cấu hình build, metadata gói phát hành và thư mục artifact theo version.

Chỉ cập nhật version của Tagify. Không đổi version thư viện hoặc dependency. Đặt artifact vào thư mục TEST hoặc RELEASE theo mục 1 và giữ tên gói do Tauri tạo.

### 8.6. Tên thư mục RELEASE theo version

- Lấy `<version>` trong `build/release/<os>/<arch>/<version>/` từ version Tagify đã đồng bộ theo mục 8.5. Đối chiếu giá trị này với metadata của gói vừa build trước khi đưa vào thư mục final. Áp dụng cùng quy tắc cho macOS arm64, macOS x64 và Windows x64.
- Khi nâng Tagify từ `1.0.1` lên `1.0.2`, lưu bộ gói macOS arm64 mới vào `build/release/macos/arm64/1.0.2/`. Khi nâng từ `1.0.9` lên `1.1.0`, lưu bộ gói mới vào `build/release/macos/arm64/1.1.0/`. Giữ nguyên tên và nội dung của các thư mục bản đã phát hành. Nếu build lại cùng version, áp dụng điều kiện thay artifact ở mục 3.
