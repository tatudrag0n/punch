# Webパンチングマシーン

スマホの内カメラで拳をリアルタイム追跡し、カメラへ向かうパンチの接近速度から
0〜999の相対スコアを測るWebゲーム。

**公開URL: https://punch.mct-official.com/**

## 遊び方

1. スマホを台などに固定する（手持ちでは測れません）
2. 拳を画面に映して静止すると自動でREADY（キャリブレーション）
3. 3・2・1・GO の合図で、カメラに向かって1発。画面の手前で止める

スコアは相対指数で、実測のパンチ力（kg）ではありません。
反応時間・ピーク接近率・接近倍率も表示します。カメラなしで全工程を
再生できるデモモード付き。

## プライバシー

- カメラ映像・拳の座標は端末内処理のみ。送信・保存・録画なし
- 解析タグ・Cookieなし。スコア履歴は localStorage に端末内のみ保存（削除ボタンあり）
- MediaPipe のモデル/WASMも同一オリジンから自ホスト配信し、外部CDNへ接続しない

## 技術

- `getUserMedia({ video: { facingMode: "user" } })`（開始ボタン押下時のみ権限要求）
- MediaPipe Hand Landmarker（`@mediapipe/tasks-vision` 0.10.14、VIDEOモード、GPU→CPUフォールバック）
- 物差しは index_MCP–pinky_MCP スパン（∝ 1/Z）。接近率 `d(ln span)/dt` と
  重心速度を実時間微分＋EMA平滑化し、ピークを tanh ソフトキャップで 0〜999 に合成
- 拳判定は指尖–掌中心距離のスパン正規化。フライング／開いた手／接近不足は無効打

## 構成

- `index.html` — 本体（単一ページ、CSS/JSインライン）
- `vision_bundle.mjs` / `wasm/` — MediaPipe Tasks Vision 0.10.14（自ホスト）
- `models/hand_landmarker.task` — 手追跡モデル（float16）
- `LICENSE-MediaPipe.txt` / `NOTICE.txt` — Apache-2.0 ライセンス表記

## 公開方法

Cloudflare Workers 静的アセット + カスタムドメイン（`wrangler.jsonc`、
workers.dev は無効）。デプロイは `~/workspace/deploy-punch.py` を実行する
（Cloudflareトークンはプロセス内サロゲート経由、ファイルに書かない）。

## ライセンス

MediaPipe は Google LLC の著作物で、Apache License 2.0 のもとで提供されています。
詳細は `LICENSE-MediaPipe.txt` と `NOTICE.txt` を参照してください。
