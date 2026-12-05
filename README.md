毎日なんとなく見に行っていたページを GitHub Actions で定期チェックし、新しい変化があったときだけ Issue で知らせる。

* 実行: JST 7:17 / 12:17 / 21:17(`.github/workflows/watch.yml`)
* 状態: `state/\\\*.json` に前回の結果を保存し、Actions がコミットする
* 初回は基準を保存するだけで通知しない
* 取得に失敗した回は状態を進めず、ワークフローが失敗する(GitHub から失敗メールが届く)

監視対象を増やすときは `watch.mjs` の `watchers` に1件追加する。
