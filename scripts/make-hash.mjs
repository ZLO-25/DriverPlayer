#!/usr/bin/env node
/**
 * 在你自己的電腦上產生密碼雜湊或 email 雜湊，貼到 GitHub Secrets。
 *
 * 用法：
 *   npm run hash -- password     產生 VITE_PASSWORD_HASH
 *   npm run hash -- email        產生 VITE_EMAIL_HASHES 的其中一筆
 *
 * 輸入時畫面不會顯示你打的字，也不會留在終端機的指令歷史裡。
 * 這支程式不連網路，結果只印在你自己的畫面上。
 */
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import { stdin, stdout } from 'node:process';

// 要跟 src/config.ts 的 auth.pbkdf2Iterations 一致（已產生的雜湊會記住自己的次數）
const PASSWORD_ITERATIONS = 600_000;
// email 每次登入要跟白名單每一筆比對，次數稍低讓手機登入不會太慢
const EMAIL_ITERATIONS = 200_000;

const kind = process.argv[2];
if (kind !== 'password' && kind !== 'email') {
  console.error('用法：npm run hash -- password  或  npm run hash -- email');
  process.exit(1);
}

// 還沒被讀走的輸入（用管線一次送進多行時會用到）
let leftover = '';

/** 讀一行輸入，不在畫面上顯示 */
function readHidden(prompt) {
  return new Promise((resolve) => {
    stdout.write(prompt);
    let value = '';
    const isTTY = stdin.isTTY;
    const finish = (rest) => {
      leftover = rest;
      if (isTTY) stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      stdout.write('\n');
      resolve(value);
    };
    // 回傳 true 代表這一行已經讀完
    const consume = (chunk) => {
      for (let i = 0; i < chunk.length; i++) {
        const ch = chunk[i];
        if (ch === '\r' || ch === '\n') {
          // 跳過 Windows 換行的 \r\n 第二個字元
          const next = ch === '\r' && chunk[i + 1] === '\n' ? i + 2 : i + 1;
          finish(chunk.slice(next));
          return true;
        }
        if (ch === '\u0003') process.exit(130); // Ctrl+C
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
      return false;
    };
    const onData = (chunk) => {
      consume(chunk);
    };
    if (leftover) {
      const rest = leftover;
      leftover = '';
      if (consume(rest)) return;
    }
    if (isTTY) stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.on('data', onData);
    stdin.resume();
  });
}

function makeHash(input, iterations) {
  const salt = randomBytes(16);
  const hash = pbkdf2Sync(input, salt, iterations, 32, 'sha256');
  return `pbkdf2-sha256$${iterations}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

if (kind === 'password') {
  const pw = await readHidden('輸入密碼：');
  const again = await readHidden('再輸入一次：');
  if (!pw || pw !== again) {
    console.error('兩次輸入不一致或是空白，請重來。');
    process.exit(1);
  }
  if (pw.length < 10) console.warn('提醒：密碼少於 10 個字元，建議再長一點。');
  console.log('\n把下面這一整行貼到 GitHub Secret「VITE_PASSWORD_HASH」：\n');
  console.log(makeHash(pw, PASSWORD_ITERATIONS));
} else {
  const email = (await readHidden('輸入允許的 Google email：')).trim().toLowerCase();
  if (!email.includes('@')) {
    console.error('看起來不是 email，請重來。');
    process.exit(1);
  }
  console.log('\n把下面這一行貼到 GitHub Secret「VITE_EMAIL_HASHES」');
  console.log('（多個帳號就各跑一次，用英文逗號串起來）：\n');
  console.log(makeHash(email, EMAIL_ITERATIONS));
}
