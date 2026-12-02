# usage: bash thumbs.sh <out_dir>   (renders <out_dir>/<id>/thumb.png from model.glb)
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="$(cd "$1" && pwd)"
CHROME=$(command -v google-chrome || command -v chromium || command -v chromium-browser)
PORT=8799
cp "$HERE/thumb.html" "$HERE/model-viewer.min.js" "$OUT/" 2>/dev/null
(cd "$OUT" && python3 -m http.server $PORT >/dev/null 2>&1 &)
sleep 1
for d in "$OUT"/*/; do
  id=$(basename "$d")
  [ -f "$d/model.glb" ] || continue
  [ -f "$d/thumb.png" ] && continue
  timeout 90 "$CHROME" --headless=new --no-sandbox --use-angle=swiftshader --enable-unsafe-swiftshader --hide-scrollbars \
    --window-size=480,480 --virtual-time-budget=15000 --screenshot="$d/thumb.png" \
    "http://localhost:$PORT/thumb.html?src=$id/model.glb" >/dev/null 2>&1
done
pkill -f "http.server $PORT"
