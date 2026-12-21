#!/usr/bin/env node
// Overnight test report (BRIEF step 6) from vhmon's health.csv: did it survive, how hot, memory, drops.
// Usage:
//   node tools/health-report.js                 # pull from the only USB phone (adb) and report
//   node tools/health-report.js -s <serial>     # pick a phone
//   node tools/health-report.js health.csv      # report on a file you already have
// health.csv holds numbers only (no video, audio, images or location).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const args = process.argv.slice(2);
let file = args.find((a) => a.endsWith('.csv'));
if (!file) {
  const adb = process.env.ADB || path.join(os.homedir(), 'Library/Android/sdk/platform-tools/adb');
  const serial = args.includes('-s') ? ['-s', args[args.indexOf('-s') + 1]] : [];
  file = path.join(os.tmpdir(), `vhmon-health-${Date.now()}.csv`);
  try {
    execFileSync(adb, [...serial, 'pull', '/sdcard/Android/data/in.vitacasahealth.vhmon/files/health.csv', file], { stdio: 'pipe' });
  } catch (e) {
    console.error('Could not pull health.csv over USB. Is the phone connected with USB debugging on?\n' + (e.stderr || e.message));
    process.exit(1);
  }
  console.log(`Pulled ${file}\n`);
}

const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
const head = lines.shift().split(',');
const rows = lines.map((l) => Object.fromEntries(l.split(',').map((v, i) => [head[i], v])))
  .map((r) => ({ ...r, t: new Date(r.time.replace(' ', 'T')), tempC: +r.tempC, battery: +r.battery, pssMb: +r.pssMb,
    availMb: +r.availMb, thermal: +r.thermal, wsDrops: +r.wsDrops, peerFails: +r.peerFails, online: r.online === 'true', charging: r.charging === 'true' }));
if (!rows.length) { console.log('health.csv is empty.'); process.exit(0); }

// Only the most recent run (the night): rows up to 3 h apart belong together.
let start = rows.length - 1;
while (start > 0 && rows[start].t - rows[start - 1].t < 3 * 3600e3) start--;
const run = rows.slice(start);
const first = run[0].t, last = run[run.length - 1].t;
const hours = (last - first) / 3600e3;
const fmt = (d) => d.toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
const minMax = (k) => [Math.min(...run.map((r) => r[k])), Math.max(...run.map((r) => r[k]))];

// vhmon writes a row every minute: a gap of 3+ minutes means it wasn't running (killed, crashed, rebooted).
const gaps = [];
for (let i = 1; i < run.length; i++) {
  const g = (run[i].t - run[i - 1].t) / 60e3;
  if (g >= 3) gaps.push(`${fmt(run[i - 1].t)} → ${fmt(run[i].t)} (${Math.round(g)} min)`);
}
// Drop counters reset when vhmon restarts; add up each segment's highest value.
let drops = 0, fails = 0, segDrops = 0, segFails = 0;
for (const r of run) {
  if (r.wsDrops < segDrops || r.peerFails < segFails) { drops += segDrops; fails += segFails; }
  segDrops = r.wsDrops; segFails = r.peerFails;
}
drops += segDrops; fails += segFails;
const [tMin, tMax] = minMax('tempC'), [pMin, pMax] = minMax('pssMb'), [aMin] = minMax('availMb'), [bMin, bMax] = minMax('battery');
const third = Math.max(1, Math.floor(run.length / 3));
const avg = (rs, k) => rs.reduce((s, r) => s + r[k], 0) / rs.length;
const memGrowth = avg(run.slice(-third), 'pssMb') - avg(run.slice(0, third), 'pssMb');
const pct = (f) => `${Math.round((100 * run.filter(f).length) / run.length)}%`;
const hot = run.filter((r) => r.tempC >= 42 || r.thermal >= 3);

const verdict = [];
verdict.push(gaps.length ? `⚠️  vhmon stopped ${gaps.length} time(s) — Android or the battery saver closed it` : '✅ ran the whole time (no gaps)');
verdict.push(tMax >= 45 ? `🔥 too hot: ${tMax}°C (step 7 must lower quality/fps when hot)` : tMax >= 40 ? `🌡  warm: max ${tMax}°C` : `✅ temperature fine: max ${tMax}°C`);
verdict.push(memGrowth > 50 ? `⚠️  memory grew by ~${Math.round(memGrowth)} MB over the night (possible leak)` : `✅ memory steady (${memGrowth >= 0 ? '+' : ''}${Math.round(memGrowth)} MB)`);
verdict.push(drops > 5 ? `⚠️  ${drops} connection drops` : `✅ ${drops} connection drop(s)`);
if (!run.every((r) => r.charging)) verdict.push(`⚠️  not charging for ${pct((r) => !r.charging)} of the night`);

console.log(`vhmon overnight report — ${fmt(first)} to ${fmt(last)} (${hours.toFixed(1)} h, ${run.length} readings)
${verdict.join('\n')}

Temperature    ${tMin}–${tMax} °C${hot.length ? `, hot (≥42°C or thermal ≥3) for ${hot.length} min` : ''}
Thermal max    ${Math.max(...run.map((r) => r.thermal))} (0 none … 3 severe … 6 shutdown, -1 unknown)
App memory     ${pMin}–${pMax} MB (growth ${Math.round(memGrowth)} MB); phone free RAM low point ${aMin} MB${run.some((r) => r.lowMemory === 'true') ? ' — LOW MEMORY seen' : ''}
Battery        ${bMin}–${bMax}%, charging ${pct((r) => r.charging)} of the time
Online         ${pct((r) => r.online)} of readings; drops ${drops}; failed viewer connections ${fails}
${head.includes('streaming') ? `Camera on      ${pct((r) => r.streaming === 'true')} of readings` : ''}
Gaps           ${gaps.length ? '\n  ' + gaps.join('\n  ') : 'none'}
`);
