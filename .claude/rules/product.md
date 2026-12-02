---
paths:
  - "apps/**"
  - "src/**"
  - "resources/**"
---

関係する要件・設計（docs/product）と進行中の作業記録を読む。docs/product/standards に従う。UIライブラリを足す前にAppKit UIを使い、取引データの更新はLakebase、分析用の書込みはDeltaにする。画面の承認前に実データへ接続しない。Bundleを変えたら明示したプロファイルで strict な検証をする。秘密情報やワークスペース・リソースのIDをコードに書かない。修正の大きさ（小・中・大）に合った確認だけを行い、変更の無い全体の再実行を繰り返さない。テストの出力（画像・trace・レポート・ログ）は test-results/ に出し、証拠として残すと決めた時だけ HARNESS_EVIDENCE_DIR で work/evidence/ の下の新しいフォルダー（日付と内容で名付け、実行ごとに別）を指定して書く。既存の証拠は上書きせず、訂正は新しいファイルで残す。receipt・承認・UI契約・taskに証拠として指定するのは work/evidence/ のファイルだけにし、test-results/ のファイルは指定しない。
