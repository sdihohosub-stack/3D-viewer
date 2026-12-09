Daily Design 3D/AR 뷰어 도우미 (PC용)
=====================================

SolidCraft 애드인 "3D/AR 뷰어 게시"에서 보낸 요청을 받아, 모델을 암호화해 고객용 뷰어
(https://sdihohosub-stack.github.io/3D-viewer/)에 바로 올리는 프로그램입니다.
창 없이 뒤에서 실행되고, Windows에 로그인할 때 자동으로 시작됩니다.

필요한 것
- Node.js: 이 폴더의 node\node.exe 를 사용합니다(별도 설치 불필요)
- 구글 드라이브 데스크톱 앱 (내 드라이브\DAILY 3D DESIGN 폴더가 PC에서 보여야 합니다)
- GitHub 토큰 1개 (아래 1번)

1. GitHub 토큰 만들기 (처음 한 번)
   1) github.com 로그인 → 오른쪽 위 프로필 → Settings
   2) 왼쪽 맨 아래 Developer settings → Personal access tokens → Fine-grained tokens
   3) Generate new token
      - Token name: daily-3d-helper
      - Expiration: 원하는 기간 (만료되면 새로 만들어 setup.bat을 다시 실행)
      - Repository access: Only select repositories → 3D-viewer
      - Permissions → Repository permissions → Contents: Read and write
   4) Generate token → 나온 값(github_pat_...)을 복사

2. 설치
   1) 이 폴더를 지우지 않을 곳에 둡니다. 예: C:\DailyDesign\daily-3d-helper
   2) setup.bat 더블클릭
      - DAILY 3D DESIGN 폴더 위치가 맞는지 확인(Enter)
      - GitHub 토큰 붙여넣기(Enter)
   3) "설정 완료"가 나오면 끝입니다. 도우미가 바로 시작되고, 다음부터는 로그인 때 자동으로 켜집니다.

3. 관리 화면(대시보드)
   - 크롬에서 http://127.0.0.1:47391/ (이 폴더의 '3D 뷰어 관리' 바로가기)
   - 프로젝트별 링크·비밀번호·썸네일, 링크 복사, 이름 수정, 비밀번호 변경, 게시 진행 상황(모래시계)
   - 이 PC에서만 열립니다.

큰 모델 자동 축소
   - GLB가 40MB를 넘거나 USDZ가 너무 크면, 게시 전에 형상(삼각형 수)을 자동으로 줄입니다.
     관리 화면에 '형상 줄이는 중'으로 보이고, 큰 조립품은 몇 분 걸립니다. 결과는 helper.log에 남습니다.
   - simplify.js와 vendor 폴더(meshoptimizer, MIT 라이선스)가 helper.js와 같은 폴더에 있어야 합니다.
   - 작업 중 메모리를 몇 GB 쓸 수 있습니다.

4. 확인과 문제 해결
   - 기록: 이 폴더의 helper.log
   - 끄기: stop-helper.bat / 다시 켜기: start-helper.vbs 더블클릭 (자동 시작 해제: 시작프로그램 폴더의 "Daily 3D Helper.vbs" 삭제)
   - 토큰이나 폴더를 바꾸려면 setup.bat을 다시 실행
   - 처리 결과는 DAILY 3D DESIGN\_3d_viewer\info.json 에 기록되고,
     SolidCraft의 "뷰어 링크·비밀번호 보기"에서 볼 수 있습니다.

주의
- config.json에 GitHub 토큰이 들어 있습니다. 이 폴더를 다른 사람과 공유하지 마세요.
- 비밀번호와 상태는 내 드라이브의 '3D뷰어_설정_비공개.json'에 있습니다. 공유하지 마세요.

[휴대폰용 관리 페이지]
- 주소: https://sdihohosub-stack.github.io/3D-viewer/admin/
- 관리자 비밀번호는 이 PC의 관리 화면(http://127.0.0.1:47391/) 맨 위 '휴대폰용 관리 페이지' 카드에 있습니다.
- 프로젝트가 생기거나 비밀번호·이름이 바뀌면 도우미가 1분 안에 목록을 다시 올립니다(PC가 켜져 있을 때).
- 휴대폰을 잃어버리면 관리 화면에서 [변경]을 눌러 관리자 비밀번호를 바꾸세요. 기억된 기기는 다시 잠깁니다.
