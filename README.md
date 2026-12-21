# demand-booking-risk

静的なウェブページ（`web/`）です。GitHub Pages で公開しています（`main` に push すると `.github/workflows/pages.yml` が `web/` を配信します）。

## 動かし方

```sh
python3 scripts/serve.py 8005    # http://localhost:8005/
```

`python3 -m http.server` でも動きますが、`serve.py` はキャッシュさせないので、差し替えたデータがすぐに反映されます。

## 作り

| 層 | 中身 |
| --- | --- |
| 画面 | `web/index.html` `web/app.js` `web/style.css` `web/risk.css`、地図は MapLibre GL JS ＋ OpenFreeMap |
| 計算（ブラウザ） | `web/engine.js`（デマンド交通の配車の計算）、`web/risk.js`（Web Worker）、`web/alt.js`（電車・路線バス・シェアサイクルの経路） |
| 実行時に取るデータ | 気象庁の天気予報 JSON、Open-Meteo のアンサンブル予報 API |
| 作り置きのデータ | `web/data/*.json`（下のスクリプトで作る） |

### データを作る

となりに `../data-exploration`（かわまるのデータ）と `../tsuin-demand`（停留所の順・車の所要時間・病院・地区の範囲を作り済み）がある前提です。
ODPT のアクセストークンは、ワークスペースの `.env` か環境変数（`ODPT_ACCESS_TOKEN`、`ODPT_CHALLENGE_TOKEN`）から読みます。

```sh
python3 scripts/build_base.py   # base.json（停留所・車の所要時間・病院・乗降実績・祝日）、geom.json
python3 scripts/build_rail.py   # rail.json（駅・列車の時刻・線路の形）
python3 scripts/build_bus.py    # bus.json（西武バスの停留所・系統・時刻）
python3 scripts/build_walk.py   # walk.json・bike.json・spots.json、bus.json に走る道の形を足す
python3 scripts/build_addr.py   # addr.json（地図で置いた地点の住所。位置参照情報を /var/tmp/isj に取ってくる）
python3.9 scripts/build_foot.py # foot.json（歩ける道のグラフ。地図で置いた地点からの道を画面の中で計算する。osmium の Python 版が要る）
```

`build_walk.py` は OSRM を 3 つ使います（車 :5055、徒歩 :5056、自転車 :5057）。
川越のまわりの OpenStreetMap（`kawagoe.osm.pbf`）は `../data-exploration/scripts/osrm_build.py kawagoe` が `/var/tmp/osrm` に作ります（車のグラフも）。
徒歩・自転車は、同じ pbf をそれぞれのディレクトリに置いて、設定を変えて作ります。

```sh
P=foot   # 自転車は P=bicycle、ディレクトリ /var/tmp/osrm-bike、ポート 5057
docker run --rm -v /var/tmp/osrm-$P:/data osrm/osrm-backend osrm-extract -p /opt/$P.lua /data/kawagoe.osm.pbf
docker run --rm -v /var/tmp/osrm-$P:/data osrm/osrm-backend osrm-partition /data/kawagoe.osrm
docker run --rm -v /var/tmp/osrm-$P:/data osrm/osrm-backend osrm-customize /data/kawagoe.osrm
docker run -d --rm -p 5056:5000 -v /var/tmp/osrm-$P:/data osrm/osrm-backend osrm-routed --algorithm mld /data/kawagoe.osrm
```

線路の形（`/var/tmp/osm-rail/rail.geojsonseq`）は、同じ pbf から作ります。

```sh
osmium tags-filter -O -o rail.pbf kawagoe.osm.pbf w/railway=rail r/route=train
osmium export -O -f geojsonseq -o /var/tmp/osm-rail/rail.geojsonseq rail.pbf
```

## データの出典

- **公共交通オープンデータセンター**（<https://ckan.odpt.org/>）
  - 埼玉県川越市 デマンド交通「かわまる」運行情報・乗降実績（提供 順風路株式会社）… CC BY 4.0
  - 西武バス 停留所・系統・時刻表 … 公共交通オープンデータ基本ライセンス
  - 東武鉄道・東日本旅客鉄道 駅・列車時刻表 … 公共交通オープンデータチャレンジ限定ライセンス
  - HELLO CYCLING（OpenStreet株式会社／公共交通オープンデータ協議会）GBFS … CC BY 4.0・ODC BY 1.0・ODbL 1.0
- **医療情報ネット**（厚生労働省）… 公共データ利用規約（第1.0版）
- **気象庁** 天気予報・過去の気象データ
- **Open-Meteo**（<https://open-meteo.com/>）アンサンブル予報 … CC BY 4.0
- **e-Stat** 国勢調査 2020 小地域境界データ（地区の範囲を作るのに使用）
- **街区レベル位置参照情報 国土交通省**（2025年版、`11201-24.0a.zip` を加工して `web/data/addr.json`）… 地図で置いた地点の住所
- **OpenStreetMap** contributors（ODbL）… 道路・線路・場所、OSRM の経路計算
  - `web/data/foot.json` は OpenStreetMap の道から作ったデータベースなので、**ODbL 1.0** で提供します
- **OpenFreeMap**（背景地図）、**Material Design Icons**（Iconify 経由、Apache License 2.0）

出典・ライセンスの詳しい表示は、画面の「このサービスについて」（`web/about.html`）にあります。

## ライセンスの注意

- **チャレンジ限定ライセンスのデータ（東武鉄道・東日本旅客鉄道）には提供期間の期限があります。**
  期限が来たら、そのデータ（`web/data/rail.json`）を外す必要があります。
- 公共交通オープンデータ基本ライセンス／チャレンジ限定ライセンスの第 8 条（元データの大部分を復元できる派生データを、
  第三者が再利用できる形で再配布すること）に触れないよう、`rail.json` は画面で使う 10 駅の時刻だけ、`bus.json` は画面で使う範囲の停留所・便だけにしています。
- 取得物（`work/`）と `.env` は `.gitignore` で除外しています。
