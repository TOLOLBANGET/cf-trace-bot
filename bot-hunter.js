'use strict';

const { Telegraf } = require('telegraf');
const axios = require('axios');
const https = require('https');
const fs = require('fs');
const path = require('path');

/*
 * ============================================================
 * CF-TRACE BOT / BOT HUNTER
 * ============================================================
 *
 * Environment:
 *
 * BOT_TOKEN          = token bot Telegram
 * ALLOWED_CHAT_ID    = ID chat yang diizinkan (opsional)
 * ALLOWED_THREAD_ID  = ID topic/thread yang diizinkan (opsional)
 *
 * Command:
 *
 * !check example.com
 *
 * ============================================================
 */

// ------------------------------------------------------------
// LOAD .env FALLBACK
// ------------------------------------------------------------
//
// Node 21 sudah bisa memakai --env-file=.env dari Additional
// Arguments. Bagian ini juga mencoba membaca .env sendiri,
// sehingga bot tetap bisa bekerja apabila argumen tersebut
// tidak diterapkan oleh panel.
//
// ------------------------------------------------------------

function loadDotEnv() {
    const envPath = path.join('/home/container', '.env');

    if (!fs.existsSync(envPath)) {
        return;
    }

    try {
        const content = fs.readFileSync(envPath, 'utf8');

        for (const rawLine of content.split(/\r?\n/)) {
            const line = rawLine.trim();

            if (!line || line.startsWith('#')) {
                continue;
            }

            const equalIndex = line.indexOf('=');

            if (equalIndex === -1) {
                continue;
            }

            const key = line.slice(0, equalIndex).trim();
            let value = line.slice(equalIndex + 1).trim();

            if (
                value.length >= 2 &&
                (
                    (value.startsWith('"') && value.endsWith('"')) ||
                    (value.startsWith("'") && value.endsWith("'"))
                )
            ) {
                value = value.slice(1, -1);
            }

            if (!process.env[key]) {
                process.env[key] = value;
            }
        }

        console.log('1. File .env berhasil dibaca.');
    } catch (error) {
        console.error('Gagal membaca .env:', error.message);
    }
}

loadDotEnv();

// ------------------------------------------------------------
// ENVIRONMENT
// ------------------------------------------------------------

const BOT_TOKEN = process.env.BOT_TOKEN?.trim();

const ALLOWED_CHAT_ID =
    process.env.ALLOWED_CHAT_ID?.trim() || '';

const ALLOWED_THREAD_ID =
    process.env.ALLOWED_THREAD_ID?.trim() || '';

const PREFIX = '!check';

// ------------------------------------------------------------
// VALIDASI TOKEN
// ------------------------------------------------------------

if (!BOT_TOKEN) {
    console.error('');
    console.error('========================================');
    console.error('ERROR: BOT_TOKEN TIDAK DITEMUKAN');
    console.error('========================================');
    console.error('');
    console.error('Pastikan BOT_TOKEN tersedia di environment');
    console.error('atau file /home/container/.env');
    console.error('');
    process.exit(1);
}

// ------------------------------------------------------------
// TELEGRAM CLIENT
// ------------------------------------------------------------

const bot = new Telegraf(BOT_TOKEN, {
    telegram: {
        agent: new https.Agent({
            keepAlive: true
        }),
        timeout: 30000
    }
});

// ------------------------------------------------------------
// LOG HELPER
// ------------------------------------------------------------

function log(message) {
    console.log(`[CF-TRACE] ${message}`);
}

// ------------------------------------------------------------
// ACCESS CONTROL
// ------------------------------------------------------------

function isAllowed(ctx) {
    // Kalau ALLOWED_CHAT_ID kosong -> semua chat diperbolehkan
    if (!ALLOWED_CHAT_ID) {
        return true;
    }

    const chatId = String(ctx.chat?.id || '');

    if (chatId !== String(ALLOWED_CHAT_ID)) {
        return false;
    }

    // Kalau ALLOWED_THREAD_ID kosong -> semua topic dalam chat
    // diperbolehkan.
    if (!ALLOWED_THREAD_ID) {
        return true;
    }

    const threadId =
        ctx.message?.message_thread_id ??
        ctx.callbackQuery?.message?.message_thread_id ??
        '';

    return String(threadId) === String(ALLOWED_THREAD_ID);
}

// ------------------------------------------------------------
// URL NORMALIZER
// ------------------------------------------------------------

function normalizeDomain(input) {
    if (!input) {
        return null;
    }

    let value = input.trim();

    value = value.replace(/^https?:\/\//i, '');
    value = value.replace(/^\/\//, '');
    value = value.split('/')[0];
    value = value.split('?')[0];
    value = value.split('#')[0];
    value = value.replace(/\.$/, '');

    if (!value) {
        return null;
    }

    // Domain sederhana / hostname.
    // Tidak menerima whitespace.
    if (/\s/.test(value)) {
        return null;
    }

    return value;
}

// ------------------------------------------------------------
// CLOUDFLARE TRACE
// ------------------------------------------------------------

async function getCloudflareTrace(domain) {
    const url = `https://${domain}/cdn-cgi/trace`;

    const response = await axios.get(url, {
        timeout: 20000,
        maxRedirects: 5,
        responseType: 'text',
        validateStatus: () => true,
        httpsAgent: new https.Agent({
            keepAlive: true
        })
    });

    return {
        status: response.status,
        headers: response.headers,
        body: String(response.data || ''),
        url
    };
}

// ------------------------------------------------------------
// PARSE TRACE
// ------------------------------------------------------------

function parseTrace(body) {
    const result = {};

    for (const line of body.split(/\r?\n/)) {
        const index = line.indexOf('=');

        if (index === -1) {
            continue;
        }

        const key = line.slice(0, index).trim();
        const value = line.slice(index + 1).trim();

        if (key) {
            result[key] = value;
        }
    }

    return result;
}

// ------------------------------------------------------------
// FORMAT TRACE
// ------------------------------------------------------------

function escapeHtml(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function formatTrace(domain, trace, status) {
    const lines = [];

    lines.push(`<b>CF TRACE</b>`);
    lines.push('');
    lines.push(`<b>Domain:</b> <code>${escapeHtml(domain)}</code>`);
    lines.push(`<b>HTTP:</b> <code>${escapeHtml(status)}</code>`);
    lines.push('');

    const preferredKeys = [
        'fl',
        'h',
        'ip',
        'ts',
        'visit_scheme',
        'uag',
        'colo',
        'http',
        'loc',
        'tls',
        'sni',
        'warp',
        'gateway',
        'rbi',
        'kex'
    ];

    let found = false;

    for (const key of preferredKeys) {
        if (trace[key] !== undefined) {
            lines.push(
                `<b>${escapeHtml(key)}</b> = <code>${escapeHtml(trace[key])}</code>`
            );

            found = true;
        }
    }

    if (!found) {
        for (const [key, value] of Object.entries(trace)) {
            lines.push(
                `<b>${escapeHtml(key)}</b> = <code>${escapeHtml(value)}</code>`
            );
        }
    }

    return lines.join('\n');
}

// ------------------------------------------------------------
// /START
// ------------------------------------------------------------

bot.start(async (ctx) => {
    if (!isAllowed(ctx)) {
        return;
    }

    await ctx.reply(
        [
            '<b>CF-TRACE BOT</b>',
            '',
            'Bot aktif.',
            '',
            `Gunakan: <code>${PREFIX} example.com</code>`
        ].join('\n'),
        {
            parse_mode: 'HTML'
        }
    );
});

// ------------------------------------------------------------
// /HELP
// ------------------------------------------------------------

bot.help(async (ctx) => {
    if (!isAllowed(ctx)) {
        return;
    }

    await ctx.reply(
        [
            '<b>CF-TRACE BOT</b>',
            '',
            `<code>${PREFIX} example.com</code>`,
            '',
            'Contoh:',
            `<code>${PREFIX} cloudflare.com</code>`
        ].join('\n'),
        {
            parse_mode: 'HTML'
        }
    );
});

// ------------------------------------------------------------
// !check
// ------------------------------------------------------------

bot.on('text', async (ctx) => {
    try {
        if (!isAllowed(ctx)) {
            return;
        }

        const text = ctx.message?.text?.trim();

        if (!text) {
            return;
        }

        // Abaikan command Telegram biasa.
        if (text.startsWith('/')) {
            return;
        }

        // Harus dimulai dengan !check
        if (!text.toLowerCase().startsWith(PREFIX)) {
            return;
        }

        const argument = text.slice(PREFIX.length).trim();

        if (!argument) {
            await ctx.reply(
                [
                    '<b>Kurang domain.</b>',
                    '',
                    `Contoh: <code>${PREFIX} example.com</code>`
                ].join('\n'),
                {
                    parse_mode: 'HTML'
                }
            );

            return;
        }

        const domain = normalizeDomain(argument);

        if (!domain) {
            await ctx.reply(
                '<b>Domain tidak valid.</b>',
                {
                    parse_mode: 'HTML'
                }
            );

            return;
        }

        log(`Request !check dari ${ctx.from?.id || 'unknown'} -> ${domain}`);

        const loadingMessage = await ctx.reply(
            `⏳ Mengecek <code>${escapeHtml(domain)}</code>...`,
            {
                parse_mode: 'HTML'
            }
        );

        try {
            const result = await getCloudflareTrace(domain);

            const trace = parseTrace(result.body);

            if (result.status >= 400) {
                await ctx.telegram.editMessageText(
                    ctx.chat.id,
                    loadingMessage.message_id,
                    undefined,
                    [
                        '<b>CF TRACE GAGAL</b>',
                        '',
                        `<b>Domain:</b> <code>${escapeHtml(domain)}</code>`,
                        `<b>HTTP:</b> <code>${result.status}</code>`,
                        '',
                        'Server mengembalikan HTTP error.'
                    ].join('\n'),
                    {
                        parse_mode: 'HTML'
                    }
                );

                return;
            }

            const output = formatTrace(
                domain,
                trace,
                result.status
            );

            await ctx.telegram.editMessageText(
                ctx.chat.id,
                loadingMessage.message_id,
                undefined,
                output,
                {
                    parse_mode: 'HTML'
                }
            );

            log(`Selesai !check ${domain}`);
        } catch (error) {
            log(`Gagal !check ${domain}: ${error.message}`);

            await ctx.telegram.editMessageText(
                ctx.chat.id,
                loadingMessage.message_id,
                undefined,
                [
                    '<b>CF TRACE GAGAL</b>',
                    '',
                    `<b>Domain:</b> <code>${escapeHtml(domain)}</code>`,
                    '',
                    `<b>Error:</b> <code>${escapeHtml(error.message)}</code>`
                ].join('\n'),
                {
                    parse_mode: 'HTML'
                }
            );
        }
    } catch (error) {
        console.error('[CF-TRACE] Handler error:', error);
    }
});

// ------------------------------------------------------------
// TELEGRAM ERROR HANDLER
// ------------------------------------------------------------

bot.catch((error, ctx) => {
    console.error(
        `[CF-TRACE] Telegram error pada update ${ctx?.update?.update_id}:`,
        error
    );
});

// ------------------------------------------------------------
// STARTUP
// ------------------------------------------------------------

async function startBot() {
    try {
        console.log('');
        console.log('========================================');
        console.log('CF-TRACE BOT');
        console.log('========================================');

        console.log('1. Bot sudah masuk ke proses startup.');
        console.log('2. Mengecek koneksi ke Telegram API...');

        const me = await bot.telegram.getMe();

        console.log('3. Telegram API TERJANGKAU.');
        console.log(`4. Bot: @${me.username}`);
        console.log(`5. Bot ID: ${me.id}`);

        if (ALLOWED_CHAT_ID) {
            console.log(
                `6. Allowed chat: ${ALLOWED_CHAT_ID}`
            );
        } else {
            console.log('6. Allowed chat: SEMUA');
        }

        if (ALLOWED_THREAD_ID) {
            console.log(
                `7. Allowed thread: ${ALLOWED_THREAD_ID}`
            );
        } else {
            console.log('7. Allowed thread: SEMUA');
        }

        console.log('8. Memulai polling Telegram...');

        await bot.launch({
            dropPendingUpdates: true
        });

        console.log('9. POLLING AKTIF.');
        console.log('10. Bot sekarang menunggu pesan Telegram...');
        console.log('');
        console.log(`Command: ${PREFIX} example.com`);
        console.log('');

    } catch (error) {
        console.error('');
        console.error('========================================');
        console.error('BOT GAGAL START');
        console.error('========================================');
        console.error(error);
        console.error('');

        process.exit(1);
    }
}

// ------------------------------------------------------------
// SHUTDOWN
// ------------------------------------------------------------

function shutdown(signal) {
    console.log('');
    console.log(`[CF-TRACE] Menerima ${signal}.`);

    try {
        bot.stop(signal);
    } catch (error) {
        console.error(
            '[CF-TRACE] Gagal menghentikan bot:',
            error.message
        );
    }

    process.exit(0);
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));

// ------------------------------------------------------------
// RUN
// ------------------------------------------------------------

startBot();
