# Daily Design 3D 뷰어

프로젝트별 비밀번호로 보호되는 3D/AR 뷰어입니다. `p/<id>/` 아래 모델 파일은 AES-GCM으로 암호화되어 있습니다.

- `tools/convert.py` — STEP/IGES/STL/3MF → 실측 GLB + USDZ
- `tools/build_site.py` — 암호화된 프로젝트 페이지 생성 (비밀번호·상태 파일은 저장소에 올리지 않음)
