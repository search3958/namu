NaeJS

JavaScript 調整ツール。

JavaScriptの圧縮・整形・難読化・未使用変数／関数の削除に対応。

外部エンジン:
- Terser 5.51.2: JavaScript圧縮
- js-beautify 2.0.3: JavaScript整形
- javascript-obfuscator 5.8.1: JavaScript難読化
- Terser unused/toplevel: 未使用変数・関数の削除（オプション）

処理はブラウザ内で行い、JavaScript本文をアプリのサーバーへ送信しません。
CSS版と同様にFile System Access APIでファイルを開き、保存時に同じファイルへ書き戻します。


構成（mosaicboard + Wren）:
- index.html: mosaicboard v5 のホスト。?lang= で6言語（ja/en/ko/ko-KP/zh-CN/zh-TW）を切り替え、
  旧URL（ja.html / en.html など）は index.html?lang=... へ転送します。
- app/main.ui: 画面構造（ヒーロー・入力・設定・結果・言語シート）。
- app/logic.wren: モード、インデント、難読化、未使用コード削除、保存、バイト数・削減率・時間・警告数、
  ファイル名、コピー／ダウンロード／保存、すべての文言と言語切替。
- 上の外部エンジンはページ側の小さなブリッジから同じバージョンで呼び出すため、出力は従来と同じです。
