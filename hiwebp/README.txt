HiWebp

画像 → WebP 変換ツール。

PNG / JPG / GIF / WebP / AVIF / BMP / SVG / HEIC / HEIF / TIFF / PSD / PDF を読み込み、WebP へ変換します。
品質・ロスレス・長辺の最大サイズを指定でき、複数ファイルをまとめて変換し、ZIP で保存できます。
画像はブラウザ内だけで処理し、サーバーへ送信しません。

外部エンジン:
- @jsquash/webp 1.5.0: WebP エンコード（WASM）
- libheif-js 1.23.2: HEIC/HEIF デコード
- utif 3.1.0: TIFF デコード
- ag-psd 31.0.2: PSD 合成画像
- pdfjs-dist 6.3.289: PDF 1ページ目の描画
- jszip 3.10.2: まとめて保存

構成（mosaicboard + Wren）:
- index.html: mosaicboard v5 のホスト。?lang= で6言語（ja/en/ko/ko-KP/zh-CN/zh-TW）を切り替え、
  旧URL（ja.html / en.html など）は index.html?lang=... へ転送します。
- app/main.ui: 画面構造（ヒーロー・ドロップ領域・ツールバー・進捗・設定／結果タブ・言語シート）。
- app/logic.wren: 品質・ロスレス・最大サイズの設定と保存、ファイル数、変換状態、進捗、結果集計、
  すべての文言と言語切替。
- ページ側はブラウザにしかできない処理（ファイル選択・各種デコード・Canvas・WebP エンコード・
  プレビュー・Blob ダウンロード・ZIP）を担当し、結果はイベントで Wren に伝えます。
