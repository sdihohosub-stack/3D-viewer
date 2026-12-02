# Daily Design 3D 뷰어

프로젝트별 비밀번호로 보호되는 3D/AR 뷰어입니다. `p/<id>/` 아래 모델 파일은 AES-GCM으로 암호화되어 있습니다.

- `tools/convert.py` — STEP/IGES/STL/3MF → 실측 GLB + USDZ
- `tools/build_site.py` — 암호화된 프로젝트 페이지 생성 (비밀번호·상태 파일은 저장소에 올리지 않음)

## 매일 자동 갱신
`tools/daily.py plan` → 새로 바뀐 드라이브 파일 목록, `tools/daily.py build` → 변환·썸네일·암호화 게시.
비밀번호와 상태(`state.json`)는 저장소가 아닌 소유자의 구글 드라이브에만 보관합니다.
