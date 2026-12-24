// FreeHub 聚合网关 — HTTP 服务入口
import http from 'node:http';
import { CONFIG, PATHS } from './config.mjs';
import { ensureDataFiles } from './store.mjs';
import { handleApi, handleGateway, serveStatic, sendText, testProvider } from './api.mjs';
import { getRuntime, getProviderInternal } from './runtime.mjs';

ensureDataFiles();
const rt = getRuntime();

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  } catch {
    return sendText(res, 400, 'Bad Request');
  }
  res.on('finish', () => {
    if (url.pathname.startsWith('/api') || url.pathname.startsWith('/v1')) {
      // 仅打印网关与管理接口访问日志（静态资源不刷屏）
      if (!url.pathname.startsWith('/api/overview') && !url.pathname.startsWith('/api/logs')) {
        console.log(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${req.method} ${url.pathname} ${res.statusCode} ${Date.now() - started}ms`);
      }
    }
  });
  try {
    if (url.pathname.startsWith('/v1/')) return await handleGateway(req, res, url);
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    return serveStatic(req, res, url, PATHS.public);
  } catch (e) {
    console.error('[server error]', e);
    if (!res.headersSent) sendText(res, 500, 'Internal Server Error');
    else try { res.end(); } catch {}
  }
});

// 启动时后台刷新一次已接入供应商的健康状态
async function refreshHealth() {
  for (const id of Object.keys(rt.keys || {})) {
    const p = getProviderInternal(id);
    if (!p || !p.apiKey) continue;
    await testProvider(p);
  }
}

function listen(port, attempt = 0) {
  server.once('error', (e) => {
    if (e.code === 'EADDRINUSE' && attempt < 10) {
      console.warn(`端口 ${port} 被占用，尝试 ${port + 1} …`);
      listen(port + 1, attempt + 1);
    } else {
      console.error('服务启动失败：', e.message);
      process.exit(1);
    }
  });
  server.listen(port, CONFIG.host, () => {
    CONFIG.port = server.address().port;
    process.send?.({ port: CONFIG.port });
    console.log('');
    console.log('  ╭──────────────────────────────────────────────────────────╮');
    console.log('  │  FreeHub · 免费大模型 API 聚合网关                        │');
    console.log('  ╰──────────────────────────────────────────────────────────╯');
    console.log(`  控制台   http://${CONFIG.host}:${CONFIG.port}`);
    console.log(`  网关     http://${CONFIG.host}:${CONFIG.port}/v1  （OpenAI 兼容）`);
    console.log(`  已接入   ${Object.keys(rt.keys || {}).join(', ') || '（无）'}`);
    console.log('');
    if (!process.env.FREEHUB_PROBE) refreshHealth().catch(() => {});
  });
}

if (process.send) process.once('disconnect', () => process.exit(0));
listen(CONFIG.port);
