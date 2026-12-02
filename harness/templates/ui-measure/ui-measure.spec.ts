// 正式な画面承認の実測（Playwright の spec の雛形、HM-0052）。
// 画面設計で決めた画面幅・倍率ごとに、3 項目を実測する: 見出しと入力欄の整列、入力文字の見切れ、表の収まり。
// 使い方は同じフォルダーの README.md。案件のアプリの e2e のフォルダーへ measure.mjs と一緒に写し、下の設定を案件の値に書き換える。
//
// 設定の受け取り方:
//   - 既定は、このファイルの先頭の定数 CONFIG。
//   - 環境変数 UI_MEASURE_CONFIG に JSON の設定ファイル（同じ形）のパスがあれば、それを読む。
//   画面幅・倍率・許容差・対象の選択子は案件の画面設計で決める。下の値は例であり、ハーネスは値を固定しない。
//
// 倍率の再現（推定。ハーネスでは実機の表示倍率と見比べて確かめていない）:
//   OS やブラウザーの表示倍率 Z で、幅 W の画面に表示すると、ページから見える CSS の幅は W ÷ Z、devicePixelRatio は Z になる。
//   そこで browser.newContext の viewport を { width: W ÷ Z, height: H ÷ Z }、deviceScaleFactor を Z にして再現する。
//   文字の描画（ヒンティング・丸め）は実機と 1px 程度ずれうるので、許容差は画面設計で決める。
//   実機で差が出たら、実機の観察を正とし、画面設計と証拠にその差を書く。
//
// 出力: 結果の JSON と画面の画像を tools/lib/test-output.mjs の testOutputDir("ui-measure") に書く。
//   既定は test-results/ui-measure/（一時の出力）。証拠として残す時だけ HARNESS_EVIDENCE_DIR に work/evidence/ の下の新しいフォルダーを指定する。
import { test, expect } from "@playwright/test";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
// measure.mjs は依存の無い判定の純関数。このファイルと同じフォルダーに写す。
import { judgeMeasurements } from "./measure.mjs";

type Viewport = { name: string; width: number; height: number };
type Screen = {
  name: string;
  path: string;
  // 見出しと入力欄の整列: 左端をそろえる要素の組（例: 見出しと、その下の入力欄）。
  alignment: { name: string; selectors: string[] }[];
  // 入力文字の見切れ: 入力欄と、入れて確かめる現実的な長さの架空の文字（無ければ今の値を測る）。
  inputs: { name: string; selector: string; sampleText?: string }[];
  // 表の収まり: 表と、それを入れる容器。横スクロールを画面設計で認めた表だけ allowHorizontalScroll: true。
  tables: { name: string; container: string; table: string; allowHorizontalScroll?: boolean }[];
};
type Config = {
  viewports: Viewport[];
  zooms: number[];
  tolerance: { alignTolerancePx: number; overflowTolerancePx: number };
  screens: Screen[];
};

// 例の値。案件の画面設計（利用者の画面幅と表示倍率）に合わせて書き換える。
const CONFIG: Config = {
  viewports: [
    { name: "pc", width: 1920, height: 1080 },
    { name: "narrow", width: 1366, height: 768 },
  ],
  // 例: 100%・125%・150%。案件で使う倍率だけを並べる。
  zooms: [1, 1.25, 1.5],
  tolerance: { alignTolerancePx: 1, overflowTolerancePx: 0 },
  screens: [
    {
      name: "example",
      path: "/",
      alignment: [{ name: "顧客名", selectors: ["#customer-name-label", "#customer-name"] }],
      inputs: [{ name: "顧客名", selector: "#customer-name", sampleText: "株式会社サンプル商事 東日本営業本部 第二営業部" }],
      tables: [{ name: "明細", container: "#detail-table-container", table: "#detail-table" }],
    },
  ],
};

function loadConfig(): Config {
  const file = process.env.UI_MEASURE_CONFIG;
  return file ? (JSON.parse(readFileSync(resolve(file), "utf8")) as Config) : CONFIG;
}

// 案件の根。既定は、アプリのフォルダー（apps/NAME）で Playwright を実行した時の 2 つ上。違う時は HARNESS_PROJECT_ROOT で指定する。
function projectRoot(): string {
  return resolve(process.env.HARNESS_PROJECT_ROOT ?? join(process.cwd(), "..", ".."));
}

async function outputDir(): Promise<string> {
  const helper = pathToFileURL(join(projectRoot(), "tools", "lib", "test-output.mjs")).href;
  const { testOutputDir } = await import(helper);
  return testOutputDir("ui-measure");
}

const config = loadConfig();

for (const screen of config.screens) {
  for (const viewport of config.viewports) {
    for (const zoom of config.zooms) {
      const label = `${screen.name}-${viewport.name}-${Math.round(zoom * 100)}`;
      test(`実測 ${label}: 見出しと入力欄の整列・入力文字の見切れ・表の収まり`, async ({ browser, baseURL }) => {
        // 推定の再現: CSS の幅 = 画面幅 ÷ 倍率、deviceScaleFactor = 倍率。
        const cssViewport = { width: Math.round(viewport.width / zoom), height: Math.round(viewport.height / zoom) };
        const context = await browser.newContext({ baseURL, viewport: cssViewport, deviceScaleFactor: zoom });
        const page = await context.newPage();
        try {
          await page.goto(screen.path);
          await page.waitForLoadState("networkidle");
          // 入力欄が無い時は fill を飛ばす（fill のタイムアウトで止めず、判定の側が「要素が見つからない」で不合格にする）。
          for (const input of screen.inputs) {
            if (input.sampleText === undefined) continue;
            const locator = page.locator(input.selector);
            if ((await locator.count()) === 0) continue;
            await locator.fill(input.sampleText);
          }
          const measurements = await page.evaluate((target) => {
            const rectOf = (selector: string) => {
              const element = document.querySelector(selector);
              if (!element) return null;
              const { left, right, top, bottom, width, height } = element.getBoundingClientRect();
              return { left, right, top, bottom, width, height };
            };
            return {
              viewportWidth: document.documentElement.clientWidth,
              alignment: target.alignment.map((group) => ({ name: group.name, elements: group.selectors.map((selector) => ({ selector, rect: rectOf(selector) })) })),
              inputs: target.inputs.map((input) => {
                const element = document.querySelector(input.selector);
                return { name: input.name, selector: input.selector, found: Boolean(element), scrollWidth: element?.scrollWidth, clientWidth: element?.clientWidth };
              }),
              tables: target.tables.map((table) => {
                const container = document.querySelector(table.container);
                return {
                  name: table.name,
                  allowHorizontalScroll: Boolean(table.allowHorizontalScroll),
                  container: { selector: table.container, rect: rectOf(table.container), scrollWidth: container?.scrollWidth, clientWidth: container?.clientWidth },
                  table: { selector: table.table, rect: rectOf(table.table) },
                };
              }),
            };
          }, screen);
          const result = judgeMeasurements(measurements, config.tolerance);
          const dir = await outputDir();
          await page.screenshot({ path: join(dir, `${label}.png`), fullPage: true });
          writeFileSync(join(dir, `${label}.json`), `${JSON.stringify({
            measuredAt: new Date().toISOString(),
            screen: screen.name,
            path: screen.path,
            viewport,
            zoom,
            reproduction: { cssViewport, deviceScaleFactor: zoom, note: "推定: CSS の幅 = 画面幅 ÷ 倍率、deviceScaleFactor = 倍率。実機の表示倍率とは確かめていない" },
            tolerance: config.tolerance,
            measurements,
            result,
          }, null, 2)}\n`);
          expect(result.reasons, `${label} の実測`).toEqual([]);
          expect(result.pass).toBe(true);
        } finally {
          await context.close();
        }
      });
    }
  }
}
