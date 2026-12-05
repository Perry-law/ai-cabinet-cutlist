import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  base: './',            // 相对路径：打包产物经 启动.command 静态服务，不挑挂载点
  build: { outDir: 'dist', rollupOptions: { input: {
    home: fileURLToPath(new URL('./home.html', import.meta.url)),
    model: fileURLToPath(new URL('./index.html', import.meta.url)),
    import: fileURLToPath(new URL('./import.html', import.meta.url)),
    outputs: fileURLToPath(new URL('./outputs.html', import.meta.url)),
    roomReview: fileURLToPath(new URL('./room-review.html', import.meta.url)),
  } } },
  // 根仓 vitest 是 node 环境；ui 的 DOM 测试用文件头 @vitest-environment jsdom 逐件指定
  // setupFiles：每条用例先把地址栏 hash 清掉——main.ts 会把选中的柜写进 #/cab/<id>（扫码深链同一套），
  // 不清就会跨用例残留，下一条用例一启动就被当成深链自动选中。
  test: { include: ['tests/**/*.test.ts'], environment: 'node', setupFiles: ['tests/setup.ts'] },
});
