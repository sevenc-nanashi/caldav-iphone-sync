![Vibecoded by GPT-6-Astra](https://img.shields.io/badge/Vibecoded--by-GPT--6--Astra-red)

# caldav-iphone-sync

iPhoneのショートカットからiCalendarを受信し、読み取り専用CalDAVで配信するサーバー。

## 起動

```sh
cp .env.example .env
docker compose up -d --build
```

予定は `calendar-data` ボリュームに保存します。

## 開発

```sh
vp i
vpr dev
vp check
vp pack
```

## iPhoneから送信

すべての受信APIに `Authorization: <PUSH_TOKEN>` を付けます。

1. `POST /push-events/begin` を本文なしで送り、JSONレスポンスの `id` を保存する（`{"id":"…"}`）。
2. iCalendarを `POST /push-events/append?id=<id>` に本文として送る。複数回送信できます。
3. 全送信成功後だけ `POST /push-events/end?id=<id>` を本文なしで送る。

appendとendにはbeginで受け取った同じIDを指定します。IDの省略・空文字は400、現在のセッションと一致しないIDは404を返します。

appendの `Content-Type` は `text/calendar; charset=utf-8` とし、1リクエストに複数のVCALENDAR・VEVENTを含められます。カレンダー名は `X-WR-CALNAME`、任意の色は `X-APPLE-CALENDAR-COLOR` から取得します。色は `#RGB`・`#RRGGBB`・`#RRGGBBAA` に対応します。

```ics
BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//iPhone Calendar Sync//JA
X-WR-CALNAME:個人
X-APPLE-CALENDAR-COLOR:#3178C6
BEGIN:VEVENT
UID:sample-event
DTSTAMP:20261127T000000Z
DTSTART:20261128T010000Z
DTEND:20261128T020000Z
SUMMARY:予定
END:VEVENT
END:VCALENDAR
```

同名のカレンダーは1つにまとめます。空のカレンダーを公開する場合も、名前を指定したVEVENTなしのVCALENDARを送信してください。

endで受信したカレンダー全体に置き換えます。送信しなかった予定・カレンダーは削除され、appendが0回なら全件削除されます。endが成功するまでは既存データを保持します。送信件数の照合はないため、appendが失敗した場合はendを送らないでください。同時に複数の送信元から同期しないでください。

同期は30分で期限切れになります。受信中にbeginを送ると現在の同期を破棄し、新しいIDで同期を開始します。破棄されたIDでのappend・endは404を返します。ただし、endによる保存処理中のbeginは409を返します。受信上限は1リクエスト8 MiB、同期全体32 MiB・10,000リクエスト・100カレンダーです。

## CalDAVから取得

接続先は `PUBLIC_URL`、認証はHTTP Basicの `CALDAV_USER` / `CALDAV_PASSWORD` です。受信トークンとは別の資格情報を使います。

- 自動検出：`/.well-known/caldav` → `/`
- Principal：`/principals/iphone/`
- Calendar home：`/calendars/iphone/`
- 個別のカレンダー・予定URLはPROPFINDで取得する

カレンダー一覧：

```sh
curl --user "$CALDAV_USER:$CALDAV_PASSWORD" \
  -X PROPFIND -H 'Depth: 1' -H 'Content-Type: application/xml' \
  --data '<d:propfind xmlns:d="DAV:"><d:prop><d:displayname/><d:resourcetype/></d:prop></d:propfind>' \
  "$PUBLIC_URL/calendars/iphone/"
```

取得したカレンダーURLを `CALENDAR_URL` に設定して予定を取得します。

```sh
curl --user "$CALDAV_USER:$CALDAV_PASSWORD" \
  -X REPORT -H 'Depth: 1' -H 'Content-Type: application/xml' \
  --data '<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"/></c:comp-filter></c:filter></c:calendar-query>' \
  "$CALENDAR_URL"
```

`calendar-multiget`、個別予定のGET／HEAD、If-None-Matchに対応します。予定のURLは名前とUIDから生成し、内容変更時にETagを更新します。利用側はPROPFINDの一覧とETagを比較し、新規・変更分を取得し、一覧から消えた予定を削除できます。

### 対応範囲

- VEVENTの読み取り専用配信。PUT／DELETE／MKCALENDAR／PROPPATCHなどは405です。
- PROPFINDのDepthは0または1を明示してください。`prop`、`allprop`、空の本文に対応します。無限Depthと`propname`は受け付けません。
- calendar-queryはVCALENDAR／VEVENTのcomp-filterとtime-rangeに対応します。プロパティ検索、calendar-dataの部分取得・展開、REPORTのtimezone指定は明示的に拒否します。
- `sync-collection`は初回の全件取得と変更なしの確認に対応します。変更履歴は保存せず、予定の追加・更新・削除後は古いトークンに403と`DAV:valid-sync-token`を返し、全件再取得を求めます。
- スケジューリング、free-busy-query、Web管理画面、購読用の単一ICS URLは提供しません。
- 日付のみ・タイムゾーン指定のない日時は、サーバーの期間検索ではUTCとして扱います。データ自体の終日・floating指定は保持します。
- 期間検索は専用スレッドで実行し、1リクエストで100,000回の展開・3秒を上限とします。超過時は507です。同時に処理できる期間検索は1件で、実行中の追加要求は503になるため時間を置いて再試行してください。大量・古い繰り返しでは、期間を絞っても上限に達する場合があります。

## ライセンス

MIT Licenseで提供されています。
