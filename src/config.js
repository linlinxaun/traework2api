'use strict';
/** 配置：环境变量、区域端点、密钥初始化。 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { randomHex } = require('./crypto');

const DEFAULT_REGIONS = {
  cn: {
    id: 'cn',
    label: '国服',
    agent_host: 'https://trae-api-cn.mchost.guru',
    ug_host: 'https://api.trae.cn',
    oauth_host: 'https://api.trae.com.cn',
    console_host: 'https://www.trae.cn',
    client_id: 'en1oxy7wnw8j9n',
    user_region: 'CN',
  },
  intl: {
    id: 'intl',
    label: '国际服',
    agent_host: 'https://core-normal.trae.ai',
    ug_host: 'https://ug-normal.trae.ai',
    oauth_host: 'https://ug-normal.trae.ai',
    console_host: 'https://www.trae.ai',
    client_id: 'ono9krqynydwx5',
    user_region: '',
  },
};

function normalizeRegion(s) {
  const v = String(s || '').trim().toLowerCase();
  if (v === 'cn' || v === 'china' || v === '国服') return 'cn';
  if (v === 'intl' || v === 'sg' || v === 'global' || v === '国际服' || v === '海外') return 'intl';
  return '';
}

function envBool(name, def) {
  const raw = String(process.env[name] === undefined ? '' : process.env[name]).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
  if (['0', 'false', 'no', 'off'].includes(raw)) return false;
  return def;
}

class Config {
  constructor(dataDir) {
    this.host = process.env.HOST || '127.0.0.1';
    this.port = Number.parseInt(process.env.PORT || '8080', 10) || 8080;
    this.dataDir = dataDir || process.env.DATA_DIR || path.join(process.cwd(), 'data');
    this.dbPath = path.join(this.dataDir, 'trae2api.db');
    this.gatewayKey = process.env.GATEWAY_API_KEY || '';
    this.secretKey = process.env.SECRET_KEY || '';
    this.cnAgentHost = (process.env.TRAE_CN_AGENT_HOST || DEFAULT_REGIONS.cn.agent_host).replace(/\/+$/, '');
    this.cnAppId = process.env.TRAE_CN_APP_ID || '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8';
    this.cnUgHost = (process.env.TRAE_CN_UG_HOST || DEFAULT_REGIONS.cn.ug_host).replace(/\/+$/, '');
    this.cnApiHost = (process.env.TRAE_CN_API_HOST || DEFAULT_REGIONS.cn.ug_host).replace(/\/+$/, '');
    this.intlHost = (process.env.TRAE_INTL_HOST || 'https://work.trae.ai').replace(/\/+$/, '');
    this.autoSwitchEnabled = envBool('AUTO_SWITCH_ENABLED', false);
    this.autoSwitchThreshold = Number.parseInt(process.env.AUTO_SWITCH_THRESHOLD || '10', 10) || 10;
    const rawMinute = String(process.env.CHECKIN_SCHEDULE_MINUTE || '').trim();
    this.checkinMinute = rawMinute ? Number.parseInt(rawMinute, 10) : null;
    this.upstreamTimeout = Number.parseInt(process.env.UPSTREAM_TIMEOUT || '60', 10) || 60;
    this.regions = JSON.parse(JSON.stringify(DEFAULT_REGIONS));
    this.startedAt = Math.floor(Date.now() / 1000);
  }

  get portNumber() {
    return this.port;
  }

  ensureKeys() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    if (!this.secretKey) {
      const p = path.join(this.dataDir, 'secret.key');
      if (fs.existsSync(p)) {
        const v = fs.readFileSync(p, 'utf8').trim();
        if (v.length >= 32) this.secretKey = v;
      }
      if (!this.secretKey) {
        this.secretKey = crypto.randomBytes(32).toString('hex');
        fs.writeFileSync(p, this.secretKey, 'utf8');
      }
    }
    if (!this.gatewayKey) {
      const p = path.join(this.dataDir, 'gateway_key.txt');
      if (fs.existsSync(p)) {
        const v = fs.readFileSync(p, 'utf8').trim();
        if (v) this.gatewayKey = v;
      }
      if (!this.gatewayKey) {
        this.gatewayKey = 'sk-' + randomHex(24);
        fs.writeFileSync(p, this.gatewayKey, 'utf8');
      }
    }
  }

  effectiveKey() {
    if (this.gatewayKey) return this.gatewayKey;
    try {
      return fs.readFileSync(path.join(this.dataDir, 'gateway_key.txt'), 'utf8').trim();
    } catch {
      return '';
    }
  }

  regionOf(rid) {
    return this.regions[normalizeRegion(rid)] || this.regions.cn;
  }

  lookupRegion(rid) {
    const key = normalizeRegion(rid);
    return key ? this.regions[key] : undefined;
  }
}

module.exports = { Config, DEFAULT_REGIONS, normalizeRegion };