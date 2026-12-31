# AGENTS.md — Tagify Project Rules

## 1. PROJECT OVERVIEW

Tagify là ứng dụng desktop local-first dùng để quản lý,
kiểm tra và chỉnh sửa metadata của file nhạc.

### Technology Stack

- Desktop: Tauri v2, Rust.
- Frontend: HTML, CSS, JavaScript, System WebView.
- Backend: Node.js.
- Metadata Worker: Python, Mutagen.
- Local Storage: JSON, SQLite.
- Sidecars: music-backend, metadata-worker.

### Project Structure

| Path | Responsibility |
| --- | --- |
| src/renderer/ | Frontend, UI, application state |
| src/tauri/ | Bridge giữa frontend và Tauri |
| src/shared/ | Constants và schemas dùng chung |
| src/main/ | Backend workflow |
| src-tauri/ | Native application, security, packaging |
| backend/ | Python metadata processing |
| scripts/ | Build và automation |
| tests/ | Automated tests |
| DESIGN.md | UI/UX design system |
| README.md | Development và technical documentation |
| CHANGELOG.md | Release history |

### Scope

- Áp dụng cho toàn bộ repository và các module của Tagify.
- Sử dụng thư mục gốc repository làm rootfolder.
- Tuân thủ yêu cầu hiện tại của user.
- Đọc các quy tắc bổ sung trong thư mục liên quan nếu có.
- Không tự mở rộng phạm vi công việc.


## 2. GENERAL DEVELOPMENT RULES

### Before Implementation

- Kiểm tra git status và các thay đổi hiện có.
- Đọc source, configuration, documentation và test liên quan.
- Hiểu workflow hiện tại trước khi chỉnh sửa.
- Xác định nguyên nhân gốc khi xử lý bug.
- Xác định các thành phần có thể bị ảnh hưởng.
- Chỉ đọc các file cần thiết; tránh phân tích lại toàn bộ
  repository nếu không cần.

### During Implementation

- Ưu tiên giải pháp đơn giản, ổn định và dễ bảo trì.
- Chỉnh sửa trong phạm vi nhỏ nhất đáp ứng yêu cầu.
- Tái sử dụng component, service, API và utility hiện có.
- Không tạo implementation trùng lặp.
- Không hardcode dữ liệu giả để che giấu lỗi.
- Không bỏ qua validation hoặc exception để build thành công.
- Không tạo workaround tạm thời thay cho việc sửa nguyên nhân.
- Không tự ý thay đổi chức năng không liên quan.
- Không tự ý thêm hoặc nâng cấp dependency.
- Không refactor toàn bộ file hoặc module nếu không cần thiết.

### Task Scope

- Nếu user chỉ yêu cầu phân tích, tư vấn, review hoặc thiết kế:
  không chỉnh sửa source và không build.
- Nếu user yêu cầu sửa code: thực hiện implementation,
  validation và TEST BUILD theo mục 9.
- Nếu phát hiện lỗi ngoài phạm vi: ghi nhận trong báo cáo,
  không tự ý mở rộng nhiệm vụ.


## 3. CODE QUALITY & ARCHITECTURE

### Architecture

- Giữ nguyên kiến trúc Tauri và các tầng hiện có.
- Renderer chịu trách nhiệm UI và application state.
- Bridge quản lý giao tiếp giữa frontend và Tauri.
- Tauri chịu trách nhiệm native operation và app lifecycle.
- Workflow backend quản lý business logic và jobs.
- Metadata worker xử lý đọc, ghi và xác minh metadata.
- Không chuyển business logic sang UI nếu không cần thiết.
- Không phá vỡ IPC, command, event hoặc JSON contract hiện có.
- Giữ tương thích với các profile và file đã được xử lý
  bởi version trước.

### Code Quality

- Tuân thủ coding convention của module đang chỉnh sửa.
- Đặt tên biến, hàm và component rõ nghĩa.
- Ưu tiên code đơn giản thay vì abstraction không cần thiết.
- Xử lý null, undefined, empty data và invalid input.
- Xử lý lỗi asynchronous và worker failure đầy đủ.
- Không bỏ qua lỗi hoặc trả về success giả.
- Chỉ thêm comment khi cần giải thích logic phức tạp.
- Xóa code và import không còn được sử dụng trong phạm vi sửa.
- Không tự format lại toàn bộ repository.

### Dependency Management

- Ưu tiên thư viện và công cụ hiện có.
- Giữ nguyên lockfile nếu thay đổi không liên quan dependency.
- Chỉ thêm dependency khi thực sự cần thiết.
- Giải thích lý do nếu cần thay đổi dependency hoặc kiến trúc.
- Không tự ý migration framework hoặc runtime.


## 4. UI/UX RULES

### Design System

- Sử dụng DESIGN.md làm tài liệu UI/UX chính.
- Tái sử dụng component, icon và design token hiện có.
- Giữ nhất quán typography, spacing, border, màu sắc.
- Đảm bảo Light Mode và Dark Mode hoạt động đúng.
- Không thêm UI hoặc nội dung ngoài yêu cầu.
- Không thay đổi layout và workflow của module không liên quan.
- Không thay đổi design system chỉ để sửa một component.

### Interaction

- Hỗ trợ loading, empty, error, success và disabled state.
- Hiển thị progress cho tác vụ xử lý hàng loạt.
- Hỗ trợ cancel khi workflow hiện có cho phép.
- Không block UI trong quá trình xử lý dữ liệu.
- Ngăn thao tác trùng lặp ngoài ý muốn.
- Giữ nhất quán keyboard shortcut và selection behavior.
- Đảm bảo focus, tooltip và feedback hoạt động đúng.
- Kiểm tra layout khi thay đổi kích thước cửa sổ.

### Data Grid

- Giữ nguyên sorting, filtering, selection và pagination.
- Tôn trọng page size do user cấu hình.
- Cập nhật row và cell khi dữ liệu thay đổi mà không yêu cầu
  user click thủ công để refresh.
- Không reset selection, scroll hoặc column configuration
  nếu không cần thiết.
- Không tự ý thay đổi thứ tự hoặc trạng thái các cột.
- Album cover phải được load theo vòng đời của grid,
  không phụ thuộc vào thao tác chọn từng row.


## 5. PERFORMANCE & RESOURCE MANAGEMENT

### General Performance

- Ưu tiên ứng dụng nhẹ, responsive và tiết kiệm tài nguyên.
- Không thực hiện computation nặng trên UI thread.
- Tránh render lại toàn bộ UI nếu chỉ thay đổi một phần.
- Không đọc lại file hoặc gọi backend khi không cần thiết.
- Giới hạn concurrency cho I/O và batch processing.
- Giải phóng listener, timer, request và resource không còn dùng.
- Không tạo polling loop hoặc background job không cần thiết.

### Data Grid & Artwork

- Giữ cơ chế pagination hoặc virtualization hiện có.
- Load cover bất đồng bộ cho các row thuộc trang hiện tại.
- Ưu tiên các row đang hiển thị trong viewport.
- Không tải artwork của toàn bộ thư viện cùng lúc.
- Tái sử dụng cache nếu còn hợp lệ.
- Deduplicate các request artwork trùng nhau.
- Invalid cache khi artwork hoặc file dữ liệu thay đổi.
- Giới hạn kích thước cache và bộ nhớ sử dụng.
- Không để kết quả request cũ ghi đè dữ liệu mới.

### Metadata Providers

- Giữ bounded concurrency và provider rate limit.
- Sử dụng timeout, cancellation và retry có giới hạn.
- Cô lập lỗi theo từng provider và từng track.
- Không để lỗi một track làm dừng toàn bộ batch.
- Không gửi request trùng lặp hoặc retry vô hạn.
- Không tự ý bổ sung provider hoặc truyền thêm dữ liệu
  người dùng ra bên ngoài.

### Auto Match

- Giữ nguyên quy tắc xác định track identity và version.
- Chỉ xếp hạng các candidate hợp lệ.
- Ưu tiên số lượng metadata field hợp lệ.
- Nếu bằng nhau, ưu tiên release date mới hơn.
- Tiếp tục áp dụng Match Score và stable identity
  theo logic hiện có.
- Không ghi đè thay đổi thủ công mới hơn của user.
- Không thay đổi ranking hoặc batch limit khi chưa được yêu cầu.
- Giữ trạng thái, provenance, progress và log của từng track.


## 6. DATA PROTECTION & APPLICATION SAFETY

Đây là các quy tắc bắt buộc nhằm bảo vệ dữ liệu của Tagify.

### Audio Files

- File nhạc nguồn luôn được xem là read-only.
- Không ghi, xóa, đổi tên, di chuyển hoặc thay thế file nguồn.
- Scan, Auto Match và chỉnh sửa metadata chỉ thay đổi draft.
- Chỉ ghi file thông qua workflow Preview & Save hiện có.
- Yêu cầu Output Folder hợp lệ trước khi save.
- Không lưu hoặc khôi phục Output Folder giữa các session.
- Không cho phép Output Folder chồng lấn cây thư mục nguồn.
- Xác minh lại source file và destination trước khi ghi.
- Không ghi đè file đã tồn tại.
- Xử lý symlink, path traversal và duplicate filename an toàn.
- Giữ atomic write và validation trước khi publish output.

### Metadata Integrity

- Chỉ cập nhật các field được user lựa chọn.
- Giữ metadata, custom tag và artwork không liên quan.
- Không tự ý xóa metadata hiện có.
- Không tự ý thay đổi codec, duration, bitrate, sample rate,
  bit depth hoặc channels của audio.
- Không re-encode audio khi chỉ chỉnh sửa metadata.
- Giữ kiểm tra audio integrity và encoded audio hash hiện có.
- Không thay đổi chính sách read-only của WAV nếu chưa được yêu cầu.
- Giữ tương thích với format metadata và lyrics hiện có.
- Không ghi đè file LRC hoặc output đã tồn tại.

### Application Profiles

Tagify dùng application identifier `com.tagify.tauri` cho cả
bản debug và bản đóng gói. Tauri xác định profile theo hệ điều hành.

Windows:

    %APPDATA%\com.tagify.tauri

macOS:

    ~/Library/Application Support/com.tagify.tauri

Profile cũ `com.musicmetadataeditor.tauri` được bảo toàn.
Chỉ chuyển dữ liệu từ profile cũ khi user cho phép.

- Không thay đổi profile path khi nâng version.
- Không tự ý xóa hoặc reset Settings, SQLite, cache,
  audit data hoặc provider credentials.
- Không hardcode, commit hoặc ghi credential vào log.
- Không sao chép dữ liệu runtime giữa các môi trường
  khi chưa được user cho phép.
- Bảo vệ mọi profile trong quá trình build và clean.

### Test Profiles

- Không sử dụng profile thực tế của user để smoke test.
- Đặt MUSIC_METADATA_DATA_DIR thành đường dẫn tuyệt đối
  tới profile kiểm thử riêng.
- Khi chạy Tauri với profile kiểm thử, đặt thêm
  MUSIC_METADATA_WEBVIEW_EPHEMERAL=1 để bật override.
- Đặt profile kiểm thử ngoài cây build/.

Ví dụ:

    Windows:
    %LOCALAPPDATA%\Tagify Build Checks\x64\data\

    macOS:
    ~/Library/Application Support/Tagify Build Checks/<arch>/data/

- Nếu phát hiện profile cũ trong build/, bảo toàn dữ liệu
  trước khi clean.
- Nếu không thể xác minh profile an toàn, dừng thao tác
  liên quan và báo blocker.


## 7. GIT & SOURCE CONTROL RULES

### Git

- Kiểm tra git status trước khi thay đổi source.
- Kiểm tra git diff sau khi hoàn thành.
- Bảo vệ các thay đổi chưa commit của user.
- Không tự ý hoàn tác thay đổi ngoài phạm vi yêu cầu.
- Không tự động commit, push, tạo tag hoặc GitHub Release.
- Không tự ý tạo, xóa hoặc chuyển branch.
- Không sử dụng thao tác phá hủy Git history hoặc dữ liệu
  khi chưa được user cho phép.

### Source Files

Luôn giữ:

- Application source code.
- Configuration và manifests.
- Dependency lockfiles.
- Build scripts.
- Resources và icons.
- Test source code.
- Documentation và release history.

Không commit:

- Build artifacts.
- Runtime profiles.
- Credentials và secrets.
- Installed dependencies.
- Generated caches.
- Temporary diagnostic files.

### Hồ sơ nội bộ và công bố

- Giữ test regression, fixture cần thiết, license bên thứ ba,
  notice và SBOM trong source. Lưu audit, báo cáo nội bộ và
  bằng chứng kiểm thử tạm trong archive/tagify-normalization/.
- Đối chiếu SHA-256 trước và sau khi lưu. Giữ provenance,
  checksum và đường dẫn của artifact lịch sử đang được tham chiếu.
  Archive, báo cáo nội bộ và test evidence chỉ lưu local.
  Không đưa các hồ sơ này lên GitHub, kể cả qua Actions.
- Trước commit, kiểm tra danh sách staged và git diff --cached.
  Loại dữ liệu riêng tư, hồ sơ nội bộ và output sinh tự động.
- Chỉ push phạm vi đã được clearance và Owner duyệt. Tuân thủ
  Source First. Chỉ công bố native installer khi đủ điều kiện
  release cho target và Owner duyệt riêng hash bộ giao.

Đảm bảo .gitignore loại trừ:

    /build/test/
    /build/release/

Chỉ chỉnh sửa .gitignore khi cần thiết.


## 8. VERSION MANAGEMENT

### Version Format

Tagify sử dụng Semantic Versioning 2.0.0 (SemVer):

    MAJOR.MINOR.PATCH

- MAJOR: phiên bản có thay đổi không tương thích ngược.
- MINOR: phiên bản bổ sung tính năng tương thích ngược.
- PATCH: phiên bản sửa lỗi tương thích ngược.
- Mỗi thành phần là số nguyên không âm.
- Không giới hạn MINOR và PATCH ở giá trị 9.
- Không sử dụng số 0 thừa ở đầu mỗi thành phần.
- Không sử dụng pre-release hoặc build metadata cho bản
  RELEASE chính thức, trừ khi user yêu cầu.

Ví dụ version hợp lệ:

    1.0.0
    1.1.10
    1.15.23
    2.10.0
    3.0.0

### Compatibility Contract

Khi xác định tính tương thích ngược của Tagify, cần
đánh giá các giao diện và hành vi đã được công bố hoặc
cam kết hỗ trợ, bao gồm:

- Chức năng hiện có của ứng dụng.
- Public API và CLI, nếu có.
- Định dạng dữ liệu và metadata được hỗ trợ.
- Application settings và configuration.
- Khả năng đọc dữ liệu từ phiên bản trước.
- Khả năng nâng cấp từ phiên bản trước.
- Các integration contract được hỗ trợ.

Không xem mọi thay đổi kiến trúc nội bộ hoặc UI
là breaking change nếu vẫn đảm bảo tính tương thích.

### Increment Rules

#### MAJOR

Tăng MAJOR thêm 1, đặt MINOR và PATCH về 0 khi:

- Có breaking change.
- Thay đổi hoặc loại bỏ API không tương thích ngược.
- Loại bỏ chức năng, định dạng hoặc integration
  đã được cam kết hỗ trợ.
- Thay đổi cấu trúc dữ liệu hoặc configuration khiến
  phiên bản mới không thể sử dụng dữ liệu cũ theo
  quy trình nâng cấp được hỗ trợ.

Ví dụ:

    1.8.12 -> 2.0.0
    2.15.3 -> 3.0.0

#### MINOR

Tăng MINOR thêm 1, đặt PATCH về 0 khi:

- Bổ sung tính năng mới tương thích ngược.
- Mở rộng chức năng hiện có.
- Bổ sung module, công cụ hoặc workflow mới.
- Bổ sung API hoặc integration tương thích ngược.
- Đánh dấu một public API là deprecated.
- Cải tiến đáng kể chức năng hoặc trải nghiệm sử dụng
  mà không tạo breaking change.

Ví dụ:

    1.5.8 -> 1.6.0
    1.9.5 -> 1.10.0

#### PATCH

Tăng PATCH thêm 1, giữ nguyên MAJOR và MINOR khi
bản release chỉ chứa các thay đổi tương thích ngược
ở mức sửa lỗi hoặc bảo trì, bao gồm:

- Sửa lỗi chức năng.
- Sửa lỗi giao diện.
- Sửa lỗi bảo mật.
- Sửa lỗi hiệu năng.
- Sửa lỗi build hoặc installer.
- Thay đổi nội bộ nhỏ, không bổ sung chức năng
  và không tạo breaking change.

Ví dụ:

    1.5.8 -> 1.5.9
    1.5.9 -> 1.5.10
    1.5.99 -> 1.5.100

### Change Classification

Khi một RELEASE chứa nhiều loại thay đổi, áp dụng
mức version cao nhất:

    MAJOR > MINOR > PATCH

Ví dụ:

- Bug fixes + New feature = MINOR.
- UI fixes + Performance fixes = PATCH.
- New feature + Breaking change = MAJOR.

Không tăng version nhiều lần cho từng thay đổi
trong cùng một RELEASE.

Việc phân loại phải dựa trên tác động thực tế và
tính tương thích, không dựa trên số lượng file,
số dòng code hoặc tên commit.

### Version Policy

| Workflow | Version |
| --- | --- |
| Fix bug | Giữ nguyên |
| Update UI | Giữ nguyên |
| New feature | Giữ nguyên |
| Refactoring | Giữ nguyên |
| TEST BUILD | Giữ nguyên |
| RELEASE BUILD mới | Tăng theo SemVer |
| Version được user chỉ định | Kiểm tra và sử dụng version đó |
| Retry RELEASE BUILD | Giữ version đích |
| Không có thay đổi cần release | Giữ nguyên |

- Chỉ tăng version khi chuẩn bị một RELEASE mới.
- Không tự tăng version trong quá trình phát triển,
  sửa lỗi, refactoring hoặc TEST BUILD.
- Khi chuẩn bị RELEASE mới, phải phân tích toàn bộ
  thay đổi kể từ RELEASE chính thức gần nhất.
- Phải xác định rõ mức tăng MAJOR, MINOR hoặc PATCH
  và lý do trước khi cập nhật version.
- Yêu cầu clean source và build final mặc định được
  xem là yêu cầu chuẩn bị RELEASE mới.
- Yêu cầu nâng version mặc định thực hiện RELEASE BUILD.
- Nếu user yêu cầu nâng version và build final trong
  cùng một nhiệm vụ, chỉ tăng version một lần.
- Nếu user chỉ định version không phù hợp với SemVer
  hoặc release history, phải xác nhận trước khi áp dụng.
- Khi RELEASE BUILD thất bại, tiếp tục retry cùng
  version đích, kể cả ở session tiếp theo.
- Nếu không xác định được đây là retry hay RELEASE mới,
  phải xác nhận với user trước khi tăng version.
- Không thay đổi nội dung artifact của một version
  đã được phát hành chính thức.
- Không tái sử dụng version đã phát hành cho source
  hoặc artifact có nội dung khác.

### Version Analysis

Trước khi xác định version cho RELEASE mới, phải:

1. Xác định RELEASE chính thức gần nhất.
2. Kiểm tra CHANGELOG.md.
3. Kiểm tra Git tags và release history có sẵn.
4. Kiểm tra Git commits và source diff kể từ RELEASE
   chính thức gần nhất.
5. Phân loại toàn bộ thay đổi theo SemVer.
6. Xác định mức tăng version cao nhất.
7. Tính toán version đích.
8. Kiểm tra version đích chưa được phát hành.
9. Đồng bộ version trước khi thực hiện RELEASE BUILD.

Không được chỉ dựa vào version trong package.json
để xác định RELEASE gần nhất.

Nếu CHANGELOG.md không đầy đủ, phải đối chiếu với
Git history và source diff để xác định thay đổi thực tế.

Nếu không đủ dữ liệu để xác định version chính xác,
phải báo cáo và xác nhận với user.

### Version Synchronization

Kiểm tra tất cả vị trí chứa version của Tagify,
bao gồm nhưng không giới hạn:

- package.json
- package-lock.json
- src-tauri/Cargo.toml
- src-tauri/Cargo.lock (package tagify)
- src-tauri/tauri.conf.json
- backend/worker.py (WORKER_VERSION)
- src/main/index.js (version dự phòng cho LRCLIB
  User-Agent khi thiếu MUSIC_METADATA_APP_VERSION)
- Build configuration
- CI/CD configuration
- README.md
- CHANGELOG.md
- src/renderer/index.html (version label #appVersion
  ở footer)
- Application và installer metadata
- Build artifact naming

Rules:

- Chỉ đồng bộ version thuộc Tagify.
- Phải kiểm tra tất cả vị trí chứa version thực tế
  trong source hiện tại.
- Không thay đổi version của dependency.
- Không chỉnh sửa release history đã được phát hành.
- Không đổi tên hoặc xóa Git tags đã phát hành.
- Không hardcode version hiện tại trong AGENTS.md.
- Không thay đổi logic ứng dụng chỉ để đồng bộ version.
- Đảm bảo version hiển thị trong UI, application
  metadata và installer nhất quán với version đích.

### Semantic Versioning Migration

Khi chuyển đổi từ Custom Sequential Versioning sang
Semantic Versioning:

- Giữ nguyên toàn bộ version đã được phát hành.
- Giữ nguyên Git tags và GitHub Releases hiện có.
- Không đánh lại số version trong release history.
- Sử dụng RELEASE chính thức gần nhất làm baseline.
- Áp dụng Semantic Versioning cho các RELEASE tiếp theo.
- Không tự động tăng MAJOR chỉ vì thay đổi quy tắc
  quản lý version.
- Chỉ điều chỉnh version của bản chưa phát hành nếu
  version đó chưa phù hợp với Semantic Versioning.

Reference:

    https://semver.org/spec/v2.0.0.html


## 9. BUILD & RELEASE WORKFLOW

### 9.1 Workflow Selection

| User Request | Required Workflow |
| --- | --- |
| Fix bug / Update code | TEST BUILD |
| Update UI / New feature | TEST BUILD |
| Build test | TEST BUILD |
| Clean source và build final | RELEASE BUILD |
| Build final / Build release | RELEASE BUILD |
| Nâng version | RELEASE BUILD |
| Retry release | RELEASE BUILD, không tăng version |
| Chỉ phân tích / Thiết kế | Không build |
| Sửa tài liệu | Không build |

- RELEASE BUILD thay thế TEST BUILD trong cùng nhiệm vụ.
- Chỉ thực hiện cả hai khi user yêu cầu.
- Thực hiện đóng gói sau khi hoàn thành các thay đổi,
  không build lại sau mỗi lần chỉnh sửa nhỏ.

### 9.2 Supported Targets

| OS | Architecture | Artifacts |
| --- | --- | --- |
| windows | x64 | NSIS -setup.exe |
| macos | arm64 | .app, .dmg |
| macos | x64 | .app, .dmg |

- Build trên môi trường native phù hợp.
- Application và cả hai sidecar phải cùng kiến trúc.
- TEST BUILD mặc định chỉ build cho OS và architecture hiện tại.
- RELEASE BUILD chỉ áp dụng cho wave đã được Owner duyệt.
- Nếu user chỉ định target, chỉ build target đó.
- Final Scope Freeze cho Scenario C áp dụng từng wave theo
  archive/tagify-normalization/reports/RELEASE_READINESS_REPORT.md.
  Wave 1 macOS ARM64, Wave 2 Windows
  x64, Wave 3 macOS Intel. Chỉ build RELEASE của wave đã được duyệt.
  Kiểm tra APFS trên macOS và NTFS trên Windows. WiX MSI
  DEFERRED_NON_BLOCKING, chỉ đưa lại vào release khi Owner yêu cầu.
- Chỉ sử dụng runner đã có và được phép truy cập.
- Nếu thiếu môi trường native, báo BLOCKED cho target tương ứng.
- Không giả lập kết quả hoặc sử dụng artifact cũ.

### 9.2.1 GitHub Releases

- Kênh phân phối duy nhất của Tagify Desktop là
  https://github.com/hieulntdev/Tagify/releases.
  Chỉ dùng DMG cho macOS và NSIS EXE cho Windows x64.
  Không dùng Docker, Docker Hub, container registry hoặc Linux.
- Giữ OD-01–21 và Final Technical Closure. Wave 1 ON_HOLD / BLOCKED,
  Wave 2 BLOCKED, Wave 3 DEFERRED. Source Publication NO-GO,
  RP-05 ON_HOLD và Public Release NOT_RELEASE_READY.
- Chỉ chạy workflow thủ công theo README khi đủ điều kiện
  Pre-Candidate và có quyền build cho đúng commit, wave và runner.
  Push, commit và tag không kích hoạt build hoặc publication.
- Áp dụng Source First. Đối chiếu installer, corresponding source,
  SBOM, notice, provenance và SHA-256 với đúng candidate.
  Chờ đủ sáu gate và phê duyệt riêng của Owner cho hash bộ binary.
  Không dùng SBOM nội bộ của TEST làm bằng chứng cho RELEASE.

### 9.3 Artifact Structure

    build/
    ├── test/
    │   ├── windows/x64/<version>/
    │   └── macos/
    │       ├── arm64/<version>/
    │       └── x64/<version>/
    └── release/
        ├── windows/x64/<version>/
        └── macos/
            ├── arm64/<version>/
            └── x64/<version>/

- Giữ tên và cấu trúc artifact do Tauri tạo.
- Không thêm timestamp, -new, -fixed hoặc (1) vào tên final.
- Giữ cấu trúc đầy đủ của bundle .app.
- Chỉ thay artifact sau khi bộ gói mới được xác minh.
- Không xóa RELEASE của version khác.

### 9.4 Build Commands

Ưu tiên các script thực tế trong package.json, scripts/
và hướng dẫn hiện hành tại README.md.

Windows x64:

    npm run build -- --bundles nsis -- --locked

macOS native:

    npm run build -- --bundles app,dmg -- --locked

- Tuân thủ toolchain và dependency của dự án.
- Giữ lockfile và sử dụng locked build khi đóng gói.
- Không tự ý cài đặt hoặc nâng cấp toàn bộ toolchain.
- Không gọi script chưa tồn tại.
- Nếu cần tự động hóa, ưu tiên tái sử dụng scripts/.
- Chỉ tạo build helper mới khi thuộc phạm vi yêu cầu.
- Khai báo MUSIC_METADATA_BUILD_CATEGORY rõ ràng theo workflow
  development, test, security-test hoặc release. Chỉ dùng test
  cho TEST thông thường. Security Verification TEST dùng security-test.
- Với security-test và release, đặt MUSIC_METADATA_NODE_ARCHIVE
  và MUSIC_METADATA_CPYTHON_ARCHIVE thành đường dẫn tuyệt đối
  đến archive đã khóa cho target. Dùng Node đúng phiên bản khóa.
  Dừng đóng gói nếu thiếu lock hoặc bằng chứng xác minh.
- Lưu provenance của chính lượt build cùng bộ artifact. Với macOS
  ARM64 strict, sao chép .desktop-build/artifact-aarch64-apple-darwin.json
  thành provenance.json trong thư mục chứa .app và .dmg.
  Chạy node scripts/verify-artifact.js <thư-mục-artifact> trước
  promote và sau khi sao chép. Đối chiếu hash executable chính,
  hai sidecar và DMG, cùng chữ ký và version của bundle.
  Giữ artifact cũ nếu provenance thiếu, cũ hoặc không khớp.

### 9.5 TEST BUILD

1. Kiểm tra version hiện tại.
2. Thực hiện validation và test liên quan.
3. Build trên target được xác định.
4. Xác minh artifact mới do chính lượt build tạo ra.
5. Kiểm tra version, architecture, format và sidecars.
6. Chuyển bộ artifact hợp lệ vào:

       build/test/<os>/<arch>/<version>/

7. Kiểm tra launch hoặc smoke test khi môi trường cho phép.
8. Báo cáo kết quả và blocker.

Không xóa hoặc thay đổi RELEASE trong workflow TEST.
Nếu TEST BUILD thất bại, giữ bản TEST hợp lệ trước đó.

### 9.6 RELEASE BUILD

1. Xác định version đích duy nhất theo mục 8.
2. Đồng bộ và kiểm tra version trước khi build.
3. Kiểm tra prerequisite và thực hiện test liên quan.
4. Tạo staging riêng cho từng lượt build và target tại:

       build/release/.staging/<run>/<os>/<arch>/

5. Đặt CARGO_TARGET_DIR thành đường dẫn tuyệt đối
   tới staging tương ứng cho lệnh RELEASE.
6. Build mới bằng lệnh native đã được xác minh.
7. Xác định output thực tế từ build log; tính cả target triple
   nếu toolchain sử dụng thư mục này.
8. Xác minh toàn bộ artifact, version và sidecars.
9. Thực hiện packaged test và runtime verification nếu có thể.
10. Chuyển bộ artifact hợp lệ vào:

        build/release/<os>/<arch>/<version>/

11. Chỉ thay bộ artifact cùng version khi bộ mới hợp lệ.
    Nếu việc cập nhật thất bại, bảo toàn bộ artifact cũ.
12. Chỉ clean TEST khi mọi target thuộc phạm vi RELEASE
    đã build và xác minh artifact thành công.
13. Dọn staging của lượt build khi không còn cần chẩn đoán.
14. Báo cáo version trước/sau và trạng thái từng target.

Nếu RELEASE thất bại hoặc hoàn thành một phần:

- Giữ version đích để retry.
- Giữ TEST hiện có.
- Giữ RELEASE hợp lệ của target đã thành công.
- Không xóa bản RELEASE cũ.
- Giữ log cần thiết để phân tích lỗi.
- Không tăng version khi retry.

### 9.7 Signing Policy

Tagify hiện được đóng gói phục vụ mục đích cá nhân.

- macOS personal build sử dụng cấu hình signing mặc định
  đã được dự án xác lập.
- Giữ quy trình ad-hoc hiện hành và cấu hình tương thích
  với Python worker.
- Không tự động áp dụng src-tauri/tauri.macos.release.conf.json
  cho personal build.
- Không yêu cầu Developer ID, notarization hoặc Authenticode
  cho personal build.
- Không tự ý thay đổi CSP, capability, permission,
  entitlement hoặc cơ chế bảo mật để xử lý lỗi build.
- Không bỏ qua lỗi xác minh chữ ký hoặc lỗi worker.
- Quy trình ký để phân phối bên ngoài chỉ thực hiện khi
  user yêu cầu và cung cấp điều kiện phù hợp.

### 9.8 Safe Cleanup

- Clean chỉ áp dụng cho output và file tạm đã xác định.
- Không xóa source, lockfiles, scripts, resources hoặc tests.
- Không xóa profile hoặc dữ liệu runtime.
- Không xóa các thay đổi chưa commit.
- Không xóa log cần thiết cho build đang thất bại.

Sau RELEASE thành công:

- Full RELEASE: dọn toàn bộ build/test/.
- RELEASE chỉ định target: chỉ dọn TEST của target đã yêu cầu,
  trừ khi user yêu cầu dọn toàn bộ TEST.
- Dọn staging, report và diagnostic output không còn cần.
- Giữ metadata phát hành và các RELEASE hợp lệ khác.


## 10. TESTING & REGRESSION

### Test Strategy

- Chạy các test phù hợp với phạm vi thay đổi.
- Ưu tiên test nhanh trước khi đóng gói.
- Bổ sung regression test đối với lỗi logic có thể tái hiện.
- Không xóa hoặc vô hiệu hóa test để đạt trạng thái pass.
- Không sửa expected result chỉ để che giấu regression.
- Không sử dụng dữ liệu thực của user cho automated test.
- Không báo PASS cho test chưa được chạy.

### Existing Test Commands

Kiểm tra script và prerequisite hiện tại trước khi thực hiện.

JavaScript:

    npm test

Python:

    npm run test:python

Packaged Backend:

    npm run test:packaged

Native Layout:

    npm run tauri -- build --debug --no-bundle --features layout-smoke --config src-tauri/tauri.smoke.conf.json

    npm run test:layout

- Khi xác minh package mới, đặt MUSIC_METADATA_BUNDLE_DIR
  thành đường dẫn tuyệt đối tới thư mục chứa cả hai sidecar
  của lượt build đó. Trên macOS dùng Tagify.app/Contents/MacOS.
  Trên Windows dùng thư mục release chứa hai file .exe.
  Khi biến này trống, test dùng sidecar có hậu tố target triple
  trong src-tauri/binaries/.
- Đảm bảo prerequisite của packaged test như ffmpeg
  và ffprobe có sẵn trước khi chạy.
- Sử dụng profile kiểm thử riêng.

### Regression Coverage

Chọn các nhóm kiểm thử liên quan:

- Import và scan file.
- Metadata read, draft edit và Preview & Save.
- Album cover và artwork cache.
- Pagination, sorting, filtering và selection.
- Auto Match, candidate ranking và cancellation.
- Lyrics và metadata format compatibility.
- Batch processing, progress, Jobs, Logs và Issues.
- Persistence và application profile.
- Unicode, tiếng Việt và special characters.
- Light/Dark Mode và window resize.
- Audio integrity và source-file protection.

### Cross-platform Verification

- Kiểm tra các thay đổi có phụ thuộc OS hoặc architecture.
- Không kết luận Windows hoạt động chỉ vì macOS đã pass,
  hoặc ngược lại.
- Nếu thiếu môi trường, ghi NOT RUN hoặc BLOCKED.


## 11. DEFINITION OF DONE

Một nhiệm vụ implementation chỉ được xem là hoàn thành
khi các điều kiện áp dụng đã được đáp ứng.

### Development

- [ ] Source thay đổi đúng phạm vi yêu cầu.
- [ ] Nguyên nhân gốc của bug đã được xử lý.
- [ ] Chức năng đáp ứng đúng yêu cầu.
- [ ] Không thay đổi chức năng ngoài phạm vi.
- [ ] Không phát sinh lỗi compile hoặc lint mới.
- [ ] Test và regression liên quan đã được thực hiện.
- [ ] Git diff đã được kiểm tra.
- [ ] Dữ liệu nguồn và runtime được bảo vệ.

### Build

- [ ] Version được đồng bộ và đúng workflow.
- [ ] Artifact được tạo từ source mới nhất của lượt build.
- [ ] Artifact đúng version, format và architecture.
- [ ] music-backend và metadata-worker có mặt và phù hợp.
- [ ] Artifact nằm đúng thư mục.
- [ ] Runtime verification được thực hiện nếu có môi trường.
- [ ] Các test và target chưa thực hiện được báo rõ.

### Release Only

- [ ] Version chỉ tăng đúng một lần cho RELEASE mới.
- [ ] Retry không làm tăng version.
- [ ] Các artifact mới đã được xác minh trước khi thay thế.
- [ ] TEST chỉ được clean khi RELEASE đạt điều kiện.
- [ ] RELEASE cũ và runtime data được bảo toàn.
- [ ] Staging và output tạm được xử lý an toàn.

Không đánh dấu hoàn thành cho bất kỳ bước nào chưa thực hiện.
Phân biệt implementation hoàn thành với build hoàn thành.


## 12. RESPONSE & REPORTING

Báo cáo ngắn gọn, rõ ràng và tập trung vào kết quả.

Sử dụng tiếng Việt mặc định, trừ khi user yêu cầu ngôn ngữ khác.
Giữ nguyên technical terms, tên file, command và error message.

### Standard Implementation Report

1. Summary
   - Nội dung đã hoàn thành.

2. Changes
   - Các file hoặc module quan trọng đã chỉnh sửa.

3. Validation
   - Test đã chạy và kết quả thực tế.

4. Build
   - Build type, version, target, status, artifact path.

5. Limitations / Blockers
   - Lỗi, môi trường thiếu hoặc các bước chưa xác minh.

### Build Report Format

    Build type: TEST / RELEASE
    Version: <version>
    Target: <os>/<arch>
    Build status: SUCCESS / FAILED / BLOCKED / NOT RUN
    Verification: PASS / FAIL / PARTIAL / NOT RUN
    Output: <actual artifact path or N/A>
    Runtime verification: <result or NOT RUN>
    Blockers: <details or None>

Với RELEASE, ghi thêm version trước và sau khi cập nhật.
Báo cáo riêng từng target nếu build đa nền tảng.

### Reporting Rules

- Không báo thành công nếu chưa xác minh.
- Không dùng artifact cũ làm kết quả của lượt build mới.
- Không che giấu lỗi hoặc giới hạn kiểm thử.
- Không đưa log dài nếu user không yêu cầu.
- Không lặp lại toàn bộ source hoặc nội dung AGENTS.md.
- Không tự ý commit hoặc push sau khi hoàn thành.
