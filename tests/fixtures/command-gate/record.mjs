// record-hooks.mjs を登録する（node --import でこのファイルを読み込む。deny の試験の入力の記録用）。
import { register } from 'node:module';
register(new URL('./record-hooks.mjs', import.meta.url));
