// 回答の画面（tools/lib/requirements-answer-page.html から作った HTML 1 枚）の script を、node:vm の中で動かすための小さな偽の DOM。
// 依存を足さずに、画面の部品（選ばれているか・使えるか・書き出しの文字）を試験で確かめるためだけの物で、ブラウザーの全部はまねない。
// まねる物: 要素の木（appendChild・insertBefore）、textContent、属性、classList、dataset、addEventListener と click・change、template、
// document.getElementById・createElement・createTextNode・querySelectorAll（「nav button」のような子孫のタグ名だけ）。
// まねない物: CSS（:has など）、配置、Blob の中身、クリップボード、ダウンロード。
import vm from 'node:vm';

class FakeNode {
  constructor(document, tagName, text = null) {
    this.ownerDocument = document;
    this.tagName = tagName;
    this.nodeType = tagName === '#text' ? 3 : 1;
    this.childNodes = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.dataset = {};
    this.properties = {};
    this.text = text;
    const node = this;
    this.classList = {
      contains: name => node.className.split(/\s+/).includes(name),
      add: name => { if (!node.classList.contains(name)) node.className = `${node.className} ${name}`.trim(); },
      remove: name => { node.className = node.className.split(/\s+/).filter(entry => entry && entry !== name).join(' '); },
      toggle: (name, force) => {
        const on = force === undefined ? !node.classList.contains(name) : Boolean(force);
        if (on) node.classList.add(name); else node.classList.remove(name);
        return on;
      },
    };
  }
  get className() { return this.attributes.get('class') ?? ''; }
  set className(value) { this.attributes.set('class', String(value)); }
  get id() { return this.attributes.get('id') ?? ''; }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === 'id') this.ownerDocument.registry.set(String(value), this);
  }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  removeAttribute(name) { this.attributes.delete(name); }
  getElementsByTagName(tag) { return this.descendants().filter(child => tag === '*' || child.tagName === String(tag).toLowerCase()); }
  removeChild(child) { child.remove(); return child; }
  hasAttribute(name) { return this.attributes.has(name); }
  // 属性と同じ名前の性質（value・type・name など）は、性質に書かれるまで属性の値を返す。
  #property(name, fallback) { return Object.hasOwn(this.properties, name) ? this.properties[name] : this.attributes.get(name) ?? fallback; }
  get value() { return this.#property('value', ''); }
  set value(value) { this.properties.value = String(value); }
  get type() { return this.#property('type', ''); }
  get name() { return this.#property('name', ''); }
  get title() { return this.#property('title', ''); }
  set title(value) { this.properties.title = String(value); }
  get checked() { return Boolean(this.properties.checked); }
  set checked(value) { this.properties.checked = Boolean(value); }
  get disabled() { return Boolean(this.properties.disabled) || this.attributes.has('disabled'); }
  set disabled(value) { this.properties.disabled = Boolean(value); }
  get open() { return Boolean(this.properties.open); }
  set open(value) { this.properties.open = Boolean(value); }
  get textContent() { return this.nodeType === 3 ? this.text : this.childNodes.map(child => child.textContent).join(''); }
  set textContent(value) {
    if (this.nodeType === 3) { this.text = String(value); return; }
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    if (String(value) !== '') this.appendChild(this.ownerDocument.createTextNode(String(value)));
  }
  get children() { return this.childNodes.filter(child => child.nodeType === 1); }
  appendChild(child) {
    if (child.tagName === '#fragment') { for (const inner of [...child.childNodes]) this.appendChild(inner); return child; }
    if (child.parentNode) child.parentNode.childNodes = child.parentNode.childNodes.filter(entry => entry !== child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  // reference の前に child を入れる（reference が無ければ末尾）。
  insertBefore(child, reference) {
    if (!reference) return this.appendChild(child);
    const index = this.childNodes.indexOf(reference);
    if (index < 0) throw new Error('偽の DOM: insertBefore の基準がこの要素の子ではない。');
    if (child.parentNode) child.parentNode.childNodes = child.parentNode.childNodes.filter(entry => entry !== child);
    child.parentNode = this;
    this.childNodes.splice(this.childNodes.indexOf(reference), 0, child);
    return child;
  }
  remove() { if (this.parentNode) { this.parentNode.childNodes = this.parentNode.childNodes.filter(entry => entry !== this); this.parentNode = null; } }
  cloneNode() {
    const copy = new FakeNode(this.ownerDocument, this.tagName, this.text);
    for (const [name, value] of this.attributes) copy.attributes.set(name, value);
    for (const child of this.childNodes) copy.appendChild(child.cloneNode(true));
    return copy;
  }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  dispatch(type) {
    const event = { type, target: this, currentTarget: this, preventDefault() {} };
    for (const listener of this.listeners.get(type) ?? []) listener.call(this, event);
  }
  // 使えない部品は押しても何も起きない（ブラウザーと同じ）。ラジオは選ばれた状態にしてから change を送る。
  click() {
    if (this.disabled) return;
    if (this.tagName === 'input' && this.type === 'radio') {
      this.checked = true;
      this.dispatch('click');
      this.dispatch('change');
      return;
    }
    this.dispatch('click');
  }
  select() {}
  /** 子孫を深さ優先で並べる（自分は含めない）。 */
  descendants() {
    const found = [];
    const walk = node => { for (const child of node.childNodes) { if (child.nodeType === 1) { found.push(child); walk(child); } } };
    walk(this);
    return found;
  }
}

class FakeDocument {
  constructor() {
    this.registry = new Map();
    this.documentElement = new FakeNode(this, 'html');
    this.body = new FakeNode(this, 'body');
    this.documentElement.appendChild(this.body);
    this.title = '';
  }
  createElement(tagName) {
    const node = new FakeNode(this, String(tagName).toLowerCase());
    if (node.tagName === 'template') node.content = new FakeNode(this, '#fragment');
    return node;
  }
  createTextNode(text) { return new FakeNode(this, '#text', String(text)); }
  importNode(node) { return node.cloneNode(true); }
  getElementById(id) {
    const node = this.registry.get(id);
    return node && node.attributes.get('id') === id ? node : null;
  }
  // 「nav button」のような、タグ名を空白で並べた子孫の選び方だけを読む。
  querySelectorAll(selector) {
    const tags = String(selector).trim().split(/\s+/);
    if (!tags.every(tag => /^[a-z][a-z0-9]*$/.test(tag))) throw new Error(`偽の DOM は「${selector}」を読めない（タグ名を空白で並べた形だけ）。`);
    let current = [this.documentElement];
    for (const tag of tags) current = [...new Set(current.flatMap(node => node.descendants().filter(child => child.tagName === tag)))];
    return current;
  }
  execCommand() { return false; }
}

/**
 * 回答の画面の HTML から、静的な部品（id のある要素・template の絵・データの script）を偽の DOM に作り、
 * 画面の script（属性の無い <script>）を node:vm で動かす。
 * @param {string} page  回答の画面の HTML
 * @param {object} [globals]  文脈に足す物（location など。渡さなければ location は無い）
 * @returns {{ document: FakeDocument, storage: Map<string, string>, find: Function, findAll: Function, byText: Function }}
 */
export function runAnswerPage(page, globals = {}) {
  const document = new FakeDocument();
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(page);
  if (!scriptMatch) throw new Error('回答の画面に、属性の無い script が無い。');
  const dataMatch = /<script id="data" type="application\/json">([\s\S]*?)<\/script>/.exec(page);
  if (!dataMatch) throw new Error('回答の画面にデータの script が無い。');
  // 本文の静的な要素（script と template の中は除く）。
  const body = page.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<template[\s\S]*?<\/template>/g, '').replace(/<head>[\s\S]*?<\/head>/, '');
  for (const match of body.matchAll(/<([a-z][a-z0-9]*)\b[^>]*\sid="([^"]+)"/g)) {
    const node = document.createElement(match[1]);
    node.setAttribute('id', match[2]);
    document.body.appendChild(node);
  }
  for (const match of page.matchAll(/<template id="([^"]+)">([\s\S]*?)<\/template>/g)) {
    const node = document.createElement('template');
    node.setAttribute('id', match[1]);
    const svg = document.createElement('svg');
    svg.setAttribute('data-source', match[1]);
    svg.appendChild(document.createTextNode(match[2]));
    node.content.appendChild(svg);
    document.body.appendChild(node);
  }
  const data = document.createElement('script');
  data.setAttribute('id', 'data');
  data.textContent = dataMatch[1];
  document.body.appendChild(data);
  const storage = new Map();
  const context = {
    document,
    window: { scrollTo() {} },
    localStorage: { getItem: key => (storage.has(key) ? storage.get(key) : null), setItem: (key, value) => { storage.set(key, String(value)); } },
    navigator: {},
    Blob: class { constructor(parts) { this.parts = parts; } },
    URL: { createObjectURL: () => 'blob:fake' },
    ...globals,
  };
  vm.runInNewContext(scriptMatch[1], context, { filename: 'answer-page.js' });
  const findAll = (root, predicate) => root.descendants().filter(predicate);
  const find = (root, predicate) => findAll(root, predicate)[0] ?? null;
  const byText = (root, tag, pattern) => find(root, node => node.tagName === tag && (typeof pattern === 'string' ? node.textContent.includes(pattern) : pattern.test(node.textContent)));
  return { document, storage, find, findAll, byText };
}

// 回答の画面の静的な要素（requirements-answer-page.html の本文の id のある要素と同じ物）。
const ANSWER_PAGE_ELEMENTS = Object.freeze([['h1', 'h1'], ['div', 'status'], ['nav', 'nav'], ...['s-intro', 's-refs', 's-figs', 's-walk', 's-qs', 's-ai', 's-next', 's-out'].map(id => ['section', id])]);

/**
 * 共有の画面の JS（requirements-answer-page.js の文字）を、渡した出す側（adapter）と一緒に偽の DOM の上で動かす。
 * board の回答の頁のように、画面の JS とデータ・見立て・書き出しの出し方を分けて試すための入口。
 * adapter は window.RequirementsAnswerAdapter に置いてから script を動かす（約束は requirements-answer-page.js の先頭）。
 * adapter の関数には偽の DOM の document を渡せるよう、adapter を作る関数（document を受けて adapter を返す）も受ける。
 * board の出す側のように、出す側自身が script で window.RequirementsAnswerAdapter を置く時は、adapter を渡さずに before にその script を渡す
 * （before の script を先に同じ文脈で動かす）。globals は文脈に足す物（fetch・location・DOMParser など。document を受ける関数でもよい）。
 * @param {{ script: string, adapter?: object|((document: FakeDocument) => object), storage?: Map<string, string>, before?: string[], globals?: object|((document: FakeDocument) => object) }} input
 * @returns {{ document: FakeDocument, storage: Map<string, string>, find: Function, findAll: Function, byText: Function }}
 */
export function runAnswerScript({ script, adapter, storage = new Map(), before = [], globals = {} }) {
  const document = new FakeDocument();
  for (const [tag, id] of ANSWER_PAGE_ELEMENTS) {
    const node = document.createElement(tag);
    node.setAttribute('id', id);
    document.body.appendChild(node);
  }
  const window = { scrollTo() {}, addEventListener() {} };
  if (adapter !== undefined) window.RequirementsAnswerAdapter = typeof adapter === 'function' ? adapter(document) : adapter;
  const context = {
    document,
    window,
    localStorage: { getItem: key => (storage.has(key) ? storage.get(key) : null), setItem: (key, value) => { storage.set(key, String(value)); } },
    navigator: {},
    ...(typeof globals === 'function' ? globals(document) : globals),
  };
  vm.createContext(context);
  for (const [index, code] of before.entries()) vm.runInContext(code, context, { filename: `before-${index + 1}.js` });
  vm.runInContext(script, context, { filename: 'requirements-answer-page.js' });
  const findAll = (root, predicate) => root.descendants().filter(predicate);
  const find = (root, predicate) => findAll(root, predicate)[0] ?? null;
  const byText = (root, tag, pattern) => find(root, node => node.tagName === tag && (typeof pattern === 'string' ? node.textContent.includes(pattern) : pattern.test(node.textContent)));
  return { document, storage, find, findAll, byText };
}
