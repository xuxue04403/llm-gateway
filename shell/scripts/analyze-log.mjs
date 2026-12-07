// analyze-log.mjs — 从网关日志里找"断线"的证据链
//
// 断线在用户侧的表现只有一句 "503 connect-refused"，但成因可能完全不同：
//   A. 引擎进程退出（崩溃/被杀） → 日志里有"退出/重启"
//   B. 端口被抢占 → 绑定失败
//   C. 引擎活着但上游全挂 → 只有上游错误，没有进程事件
//   D. 引擎活着但卡死（不 accept） → 有请求进来却没有对应 [call]
// 这个脚本把四类证据分别数出来，避免瞎猜。
import fs from 'node:fs';
import readline from 'node:readline';

const file = process.argv[2];
if (!file) {
  console.error('用法: node analyze-log.mjs <gateway.log>');
  process.exit(2);
}

const cutoff = Date.now() - Number(process.argv[3] || 7) * 86400_000;

const pats = {
  start: /启动 llm-gateway-rust v|==== .*启动/,
  exit: /退出|exit code|停止|killed|terminated/i,
  bindFail: /绑定失败|os error 10048|address already in use/i,
  upstreamFail: /status=(fail|error)|上游.*失败|ECONNREFUSED|ETIMEDOUT|ECONNRESET|socket hang up/i,
  breaker: /熔断|breaker|冷却|cooldown/i,
  egress: /代理|proxy|egress/i,
  served: /^\[[^\]]+\]\s+served /,
  call: /\[call\]/,
  quota: /429|quota|额度|strike|封号/i,
};

const counts = Object.fromEntries(Object.keys(pats).map((k) => [k, 0]));
const samples = {};
let lines = 0;
let firstTs = null;
let lastTs = null;
const perMinute = new Map();

const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
for await (const line of rl) {
  lines++;
  const m = /^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/.exec(line);
  if (m) {
    lastTs = m[1];
    if (!firstTs) firstTs = m[1];
    const ts = new Date(m[1].replace(' ', 'T') + '+08:00').getTime();
    if (ts >= cutoff) {
      const k = m[1].slice(0, 16);
      perMinute.set(k, (perMinute.get(k) || 0) + 1);
    }
  }
  for (const [k, re] of Object.entries(pats)) {
    if (re.test(line)) {
      counts[k]++;
      if (!samples[k]) samples[k] = [];
      if (samples[k].length < 6) samples[k].push(line.slice(0, 300));
    }
  }
}

// 找"整分钟一条日志都没有"的空洞：引擎卡死时通常表现为日志静默
const mins = [...perMinute.keys()].sort();
const gaps = [];
for (let i = 1; i < mins.length; i++) {
  const a = new Date(mins[i - 1] + ':00Z').getTime();
  const b = new Date(mins[i] + ':00Z').getTime();
  const d = (b - a) / 60000;
  if (d >= 10) gaps.push({ from: mins[i - 1], to: mins[i], minutes: d });
}

console.log(
  JSON.stringify(
    { file, lines, firstTs, lastTs, counts, gaps: gaps.slice(0, 20), samples },
    null,
    2,
  ),
);
