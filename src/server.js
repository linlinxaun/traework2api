'use strict';
/** 启动内嵌 HTTP 服务（Electron 主进程与命令行共用）。 */
const fs = require('node:fs');
const path = require('node:path');
const { Config, normalizeRegion } = require('./config');
const { Store } = require('./store');
const { Service } = require('./service');
const { App, createServer } = require('./api');

/** 解析 web 目录：打包后位于 resources/web，开发时位于仓库根 web/。 */
function resolveWebDir(explicit) {
  const candidates = [];
  if (explicit) candidates.push(explicit);
  if (process.env.WEB_DIR) candidates.push(process.env.WEB_DIR);
  if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'web'));
  candidates.push(path.join(__dirname, '..', 'web'));
  candidates.push(path.join(__dirname, '..', '..', 'web'));
  for (const c of candidates) {
    try {
      if (c && fs.existsSync(path.join(c, 'index.html'))) return c;
    } catch {
      /* ignore */
    }
  }
  return candidates[0];
}

/** 解析数据目录：优先 exe 同目录 data/，不可写则回落到 userData。 */
function resolveDataDir(preferred) {
  const cands = [];
  if (process.env.DATA_DIR) cands.push(process.env.DATA_DIR);
  if (preferred) cands.push(preferred);
  cands.push(path.join(__dirname, '..', 'data'));
  for (const dir of cands) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
      return dir;
    } catch {
      /* 尝试下一个 */
    }
  }
  return cands[0];
}

function createLogger(dataDir) {
  let stream = null;
  try {
    stream = fs.createWriteStream(path.join(dataDir, 'server.log'), { flags: 'a' });
  } catch {
    stream = null;
  }
  const write = (level, args) => {
    const msg = `[${new Date().toISOString()}] ${level} ${args
      .map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
      .join(' ')}`;
    try {
      if (stream) stream.write(msg + '\n');
    } catch {
      /* ignore */
    }
    if (level === 'ERROR') console.error(msg);
    else console.log(msg);
  };
  return {
    info: (...a) => write('INFO', a),
    warning: (...a) => write('WARN', a),
    error: (...a) => write('ERROR', a),
    // 兼容 logger.log('INFO', ...) 的旧调用写法，避免启动自愈任务抛 TypeError 直接退出进程
    log: (level, ...a) => write(String(level || 'INFO').toUpperCase(), a),
    debug: () => {},
    close: () => {
      try {
        if (stream) stream.end();
      } catch {
        /* ignore */
      }
    },
  };
}

function listen(server, host, port) {
  return new Promise((resolve, reject) => {
    const onError = (e) => {
      server.removeListener('listening', onListening);
      reject(e);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve(server.address().port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

/**
 * 启动服务。
 * @param {{dataDir?:string, webDir?:string, port?:number, host?:string, logToConsole?:boolean}} opts
 */
async function startServer(opts = {}) {
  const dataDir = resolveDataDir(opts.dataDir);
  const webDir = resolveWebDir(opts.webDir);
  const cfg = new Config(dataDir);
  if (opts.port) cfg.port = opts.port;
  if (opts.host) cfg.host = opts.host;
  cfg.ensureKeys();

  const logger = createLogger(dataDir);
  const store = new Store(cfg.dbPath, cfg.secretKey);
  const svc = new Service(cfg, store, logger);
  svc.startScheduler();
  const app = new App(cfg, store, svc, webDir);
  const server = createServer(app);
  server.keepAliveTimeout = 120000;

  let port = cfg.port;
  const basePort = port;
  for (let i = 0; i <= 20; i += 1) {
    try {
      port = await listen(server, cfg.host, basePort + i);
      break;
    } catch (e) {
      if (e && e.code === 'EADDRINUSE' && i < 20) continue;
      store.close();
      throw e;
    }
  }
  cfg.port = port;

  // 把监听端口写给 Electron 主进程（子进程模式），主进程据此加载界面
  const runtimeFile = path.join(dataDir, 'runtime.json');
  try {
    fs.writeFileSync(runtimeFile, JSON.stringify({ port, pid: process.pid, started: Date.now() }), 'utf8');
  } catch {
    /* ignore */
  }

  // 启动后异步执行：先立即签到（全部启用账号），再刷新一次上游模型列表
  // 均不阻塞窗口显示，出错只写日志
  setImmediate(() => {
    (async () => {
      if (store.getSetting('checkin_on_start') !== '0') {
        try {
          const enabled = store.listAccounts().filter((a) => a.enabled);
          if (enabled.length) {
            const results = await svc.checkinAll();
            logger.log('INFO', `启动立即签到 results=${JSON.stringify(results)}`);
          }
        } catch (e) {
          logger.log('WARN', `启动立即签到失败: ${e && e.message ? e.message : e}`);
        }
      }
      try {
        const accs = store.listAccounts().filter((a) => a.enabled && normalizeRegion(a.region) === 'cn');
        const models = await svc.upstream.modelsWithAccount(accs[0] || null);
        if (!models.length) throw new Error('上游返回空模型列表');
        if (store.modelCount() !== models.length) {
          store.replaceModels(models);
          logger.log('INFO', `模型列表已刷新: ${models.length} 个`);
        }
      } catch (e) {
        logger.log('WARN', `启动刷新模型列表失败: ${e && e.message ? e.message : e}`);
      }
    })().catch((e) => logger.log('WARN', `启动后台任务异常: ${e && e.message ? e.message : e}`));
  });

  const close = () => {
    try {
      server.close();
    } catch {
      /* ignore */
    }
    try {
      if (fs.existsSync(runtimeFile)) fs.rmSync(runtimeFile, { force: true });
    } catch {
      /* ignore */
    }
    try {
      store.close();
    } catch {
      /* ignore */
    }
    logger.close();
  };

  return { cfg, store, svc, app, server, port, dataDir, webDir, logger, close };
}

module.exports = { startServer, resolveWebDir, resolveDataDir, createLogger };

if (require.main === module) {
  const args = process.argv.slice(2);
  const getArg = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const portArg = getArg('-port') || getArg('--port');
  startServer({ port: portArg ? Number.parseInt(portArg, 10) : undefined })
    .then((ctx) => {
      const url = `http://127.0.0.1:${ctx.port}/`;
      console.log('');
      console.log('  TraeWork2API · Node.js 版');
      console.log('  ────────────────────────────────────────────');
      console.log(`  管理页面: ${url}`);
      console.log(`  API 地址: http://127.0.0.1:${ctx.port}/v1`);
      console.log(`  数据目录: ${ctx.dataDir}`);
      console.log('  按 Ctrl+C 停止服务');
      console.log('  ────────────────────────────────────────────');
      console.log('');
      const stop = () => {
        ctx.close();
        process.exit(0);
      };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
    })
    .catch((e) => {
      console.error('启动失败:', e);
      process.exit(1);
    });
}