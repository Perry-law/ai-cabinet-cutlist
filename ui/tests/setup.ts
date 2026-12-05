// 全局用例隔离：每条用例都从「地址栏没有 hash」开始。
//
// 起因：main.ts 现在会把选中的柜同步进地址（#/cab/<柜体id>，和标签二维码的扫码深链是同一套）。
// 这是想要的行为——刷新、转发都能落回同一个柜——但也意味着「选了 C1」会留在 jsdom 的
// location 里，下一条用例启动时会被当成深链自动选中 C1，于是「未选柜体」一类断言就假红了。
//
// 用 replaceState 而不是赋 location.hash：赋 hash 会异步抛 hashchange，
// 而 vi.resetModules() 重进 main.ts 后，上一个实例挂的 hashchange 监听器还活着，
// 它一 render 就往共用的 canvas3d 桩里写一笔，用例之间照样串味。replaceState 不触发事件。
import { beforeEach } from 'vitest';

beforeEach(() => {
  if (typeof history === 'undefined' || typeof location === 'undefined') return;  // node 环境的用例没有这两样
  try { history.replaceState(null, '', location.pathname); } catch { /* file:// 等不支持就跳过 */ }
});
