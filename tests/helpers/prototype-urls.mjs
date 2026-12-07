// 試作の画面の URL の規則を確かめる例（CLI の requirements-prototype.mjs と、board の頁の JS の両方の試験で使う）。
// 規則: http か https、host は書いた文字のまま localhost・127.0.0.1・[::1]（大文字と小文字は問わない）、ポートと経路は任意。
// 利用者名とパスワード・?・#・2,048 字超・ほかの scheme・127.1 などの別の書き方・空白と制御文字・\ は断る。
export const PROTOTYPE_URL_LIMIT = 2048;
const LONG_PATH = 'http://localhost:5173/';

/** 断る形ごとの URL（[説明, URL]）。 */
export const REFUSED_PROTOTYPE_URLS = Object.freeze([
  ['ほかの host', 'http://example.com/orders'],
  ['ほかの host（localhost に似た名前）', 'http://localhost.example.com/'],
  ['ほかの host（127.0.0.1 の別の書き方）', 'http://127.1:3000/'],
  ['ほかの host（0.0.0.0）', 'http://0.0.0.0:3000/'],
  ['javascript: の scheme', 'javascript:alert(1)'],
  ['data: の scheme', 'data:text/html,<p>x</p>'],
  ['file: の scheme', 'file:///C:/tmp/a.html'],
  ['ftp: の scheme', 'ftp://localhost/'],
  ['利用者名とパスワード', 'http://user:pass@localhost:5173/'],
  ['利用者名（host の前に localhost を書いた外の host）', 'http://localhost@example.com/'],
  ['利用者名（外の名前の後ろに localhost）', 'http://example.com@localhost:5173/'],
  ['クエリ', 'http://localhost:5173/orders?token=abc'],
  ['空のクエリ', 'http://localhost:5173/?'],
  ['#', 'http://localhost:5173/#token=abc'],
  ['2,048 字を超える物', LONG_PATH + 'a'.repeat(PROTOTYPE_URL_LIMIT - LONG_PATH.length + 1)],
  ['斜線の無い形', 'http:localhost:5173/'],
  ['\\ を含む物', 'http:\\\\localhost:5173/'],
  ['前の空白', ' http://localhost:5173/'],
  // URL の解析では host が 127.0.0.1・localhost・[::1] になるが、書いた形が違う物（書いた形の比較で断る）。
  ['127.0.0.1 の 16 進の書き方', 'http://0x7f.1/'],
  ['全角の localhost', 'http://ｌｏｃａｌｈｏｓｔ/'],
  ['長い s（ſ）の localhost', 'http://localhoſt/'],
  ['[::1] の省略しない書き方', 'http://[0:0:0:0:0:0:0:1]/'],
  ['斜線が 3 つ', 'http:///localhost/'],
]);

/** 通す URL。最後は 2,048 字ちょうど。 */
export const ACCEPTED_PROTOTYPE_URLS = Object.freeze([
  'http://localhost:5173/orders',
  'http://localhost',
  'https://127.0.0.1:8443/',
  'http://[::1]:3000/a/b',
  'HTTP://LOCALHOST:3000/x',
  'http://localhost:5173/商品/一覧',
  LONG_PATH + 'a'.repeat(PROTOTYPE_URL_LIMIT - LONG_PATH.length),
]);
