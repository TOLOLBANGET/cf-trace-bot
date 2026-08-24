'use strict';

const fs = require('fs');
const { Telegraf } = require('telegraf');
const axios = require('axios');
const https = require('https');

// ===================================================
// LOAD .ENV MANUAL
// ===================================================

const ENV_FILE = '/home/container/.env';

if (fs.existsSync(ENV_FILE)) {
  try {
    const lines = fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/);

    for (const rawLine of lines) {
      const line = rawLine.trim();

      if (!line || line.startsWith('#')) {
        continue;
      }

      const separator = line.indexOf('=');

      if (separator === -1) {
        continue;
      }

      const key = line.slice(0, separator).trim();
      let value = line.slice(separator + 1).trim();

      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }

      if (key && !process.env[key]) {
        process.env[key] = value;
      }
    }

    console.log('✅ .env berhasil dimuat.');
  } catch (err) {
    console.error('❌ Gagal membaca .env:', err.message);
  }
}

// ===================================================
// KONFIGURASI
// ===================================================

const BOT_TOKEN = process.env.BOT_TOKEN;
const ALLOWED_CHAT_ID = process.env.ALLOWED_CHAT_ID || '';
const ALLOWED_THREAD_ID = process.env.ALLOWED_THREAD_ID || '';

const PREFIX = '!check';

if (!BOT_TOKEN) {
  console.error('❌ BOT_TOKEN belum diset di environment atau .env');
  process.exit(1);
}

const bot = new Telegraf(BOT_TOKEN);

console.log('🤖 Bot Eliminator Proxy Cloudflare (Bulk Multi-IP) memulai...');

// ===================================================
// TELEGRAM CONNECTION TEST
// ===================================================

async function testTelegram() {
  try {
    const me = await axios.get(
      `https://api.telegram.org/bot${BOT_TOKEN}/getMe`,
      {
        timeout: 10000
      }
    );

    if (me.data?.ok) {
      console.log(
        `✅ Telegram API OK: @${me.data.result.username || 'unknown'}`
      );
    } else {
      console.error('❌ Telegram API mengembalikan respons tidak valid.');
    }
  } catch (err) {
    console.error(
      '❌ Gagal menghubungi Telegram API:',
      err.code || err.message
    );

    process.exit(1);
  }
}

// ===================================================
// BOT HANDLER
// ===================================================

bot.on('text', async (ctx) => {
  try {
    const text = ctx.message.text.trim();

    // 1. Validasi Perintah !check
    if (!text.startsWith(PREFIX)) {
      return;
    }

    // 2. Validasi Chat ID & Thread ID
    const chatId = ctx.chat.id.toString();

    if (
      ALLOWED_CHAT_ID &&
      chatId !== ALLOWED_CHAT_ID.toString()
    ) {
      return;
    }

    const threadId = ctx.message.message_thread_id
      ? ctx.message.message_thread_id.toString()
      : null;

    if (
      ALLOWED_THREAD_ID &&
      threadId !== ALLOWED_THREAD_ID.toString()
    ) {
      return;
    }

    // 3. Ekstraksi Daftar IP dari Pesan
    const lines = text.split('\n');
    let rawInputs = [];

    if (lines.length === 1) {
      // Format:
      // !check 202.155.95.132:443

      const parts = text.split(/\s+/);

      parts.shift();

      rawInputs = parts;
    } else {
      // Format:
      // !check
      // IP1:PORT
      // IP2:PORT

      lines.shift();

      rawInputs = lines
        .map(line =>
          line
            .replace(/!check/g, '')
            .trim()
        )
        .filter(line => line.length > 0);
    }

    // Tidak ada IP
    if (rawInputs.length === 0) {
      return ctx.reply(
        '❌ Format salah!\n\n' +
        'Penggunaan 1 IP:\n' +
        '!check 202.155.95.132:443\n\n' +
        'Penggunaan Banyak IP:\n' +
        '!check\n' +
        '147.139.189.225:443\n' +
        '172.232.239.176:443',
        {
          message_thread_id: threadId
        }
      );
    }

    // Maksimal 20 IP
    if (rawInputs.length > 20) {
      return ctx.reply(
        '⚠️ Maksimal 20 IP dalam sekali pengecekan!',
        {
          message_thread_id: threadId
        }
      );
    }

    const totalIP = rawInputs.length;

    // Pesan loading
    const sentMsg = await ctx.reply(
      `⏳ Memeriksa ${totalIP} kandidat IP sekaligus...`,
      {
        message_thread_id: threadId
      }
    );

    // ===================================================
    // CLOUDFLARE HTTPS AGENT
    // ===================================================

    const agent = new https.Agent({
      rejectUnauthorized: false,
      servername: 'speed.cloudflare.com'
    });

    // ===================================================
    // PROSES SEMUA IP SECARA PARALEL
    // ===================================================

    const results = await Promise.all(
      rawInputs.map(async (rawInput) => {
        let ip = rawInput;
        let port = '443';

        // IPv6 format:
        // [2606:4700::1111]:443

        if (
          ip.includes('[') &&
          ip.includes(']')
        ) {
          const m = ip.match(
            /\[(.*?)\](?::(\d+))?/
          );

          if (m) {
            ip = m[1];

            if (m[2]) {
              port = m[2];
            }
          }
        }

        // IPv4 format:
        // 1.2.3.4:443

        else if (ip.split(':').length === 2) {
          const p = ip.split(':');

          ip = p[0];
          port = p[1];
        }

        const isIpv6 = ip.includes(':');

        const targetUrl = isIpv6
          ? `https://[${ip}]:${port}/cdn-cgi/trace`
          : `https://${ip}:${port}/cdn-cgi/trace`;

        const startTime = Date.now();

        try {
          const response = await axios.get(
            targetUrl,
            {
              headers: {
                'Host': 'speed.cloudflare.com'
              },

              httpsAgent: agent,

              timeout: 5000
            }
          );

          const latency =
            Date.now() - startTime;

          const body = response.data;

          // =================================================
          // VALIDASI CLOUDFLARE TRACE
          // =================================================

          if (
            typeof body === 'string' &&
            body.includes('colo=') &&
            body.includes(
              'h=speed.cloudflare.com'
            )
          ) {
            const colo =
              body.match(/colo=(.*)/)?.[1] ||
              'N/A';

            const realIp =
              body.match(/ip=(.*)/)?.[1] ||
              'N/A';

            const loc =
              body.match(/loc=(.*)/)?.[1] ||
              'N/A';

            return {
              status: 'LIVE',
              rawInput,
              latency,
              realIp,
              loc,
              colo
            };
          }

          return {
            status: 'DEAD',
            rawInput,
            reason: 'Bukan Cloudflare'
          };

        } catch (err) {
          return {
            status: 'DEAD',
            rawInput,
            reason: 'Timeout/Error'
          };
        }
      })
    );

    // ===================================================
    // SUSUN LAPORAN
    // ===================================================

    let report =
      `⚡ [${totalIP}/${totalIP}] PROXY BULK REPORT\n` +
      `──────────────────────────\n`;

    let liveCount = 0;
    let deadCount = 0;

    results.forEach((item) => {
      if (item.status === 'LIVE') {
        liveCount++;

        report +=
          `🟢 <b>LIVE</b> (${item.latency} ms) | 🚀 ${item.colo}\n` +
          `🌐 <code>${item.rawInput}</code>\n` +
          `📡 REAL: <code>${item.realIp}</code> [${item.loc}]\n` +
          `──────────────────────────\n`;

      } else {
        deadCount++;

        report +=
          `🔴 <b>DEAD</b> | 🌐 <code>${item.rawInput}</code>\n` +
          `──────────────────────────\n`;
      }
    });

    report +=
      `\n📊 <b>SUMMARY</b>:\n` +
      `🟢 Live : ${liveCount}\n` +
      `🔴 Dead : ${deadCount}`;

    // ===================================================
    // UPDATE PESAN LAPORAN
    // ===================================================

    try {
      await ctx.telegram.editMessageText(
        ctx.chat.id,
        sentMsg.message_id,
        null,
        report,
        {
          parse_mode: 'HTML'
        }
      );
    } catch (err) {
      console.error(
        '❌ Gagal update pesan Telegram:',
        err.message
      );
    }

  } catch (err) {
    console.error(
      '❌ Handler error:',
      err.message
    );
  }
});

// ===================================================
// TELEGRAM ERROR HANDLER
// ===================================================

bot.catch((err) => {
  console.error(
    '❌ Telegram bot error:',
    err
  );
});

// ===================================================
// START BOT
// ===================================================

async function startBot() {
  await testTelegram();

  console.log(
    '🚀 Memulai polling Telegram...'
  );

  try {
    await bot.launch({
      dropPendingUpdates: true
    });

    console.log(
      '✅ Bot Eliminator Proxy Cloudflare aktif.'
    );
  } catch (err) {
    console.error(
      '❌ Gagal menjalankan polling:',
      err.message
    );

    process.exit(1);
  }
}

// ===================================================
// GRACEFUL SHUTDOWN
// ===================================================

process.once(
  'SIGINT',
  () => bot.stop('SIGINT')
);

process.once(
  'SIGTERM',
  () => bot.stop('SIGTERM')
);

// ===================================================
// RUN
// ===================================================

startBot();
