'use strict';

const { Telegraf } = require('telegraf');
const axios = require('axios');
const https = require('https');
const dns = require('dns').promises;

// ============================================================
// CONFIG
// ============================================================

const BOT_TOKEN = process.env.BOT_TOKEN;
const ALLOWED_CHAT_ID = process.env.ALLOWED_CHAT_ID || '';
const ALLOWED_THREAD_ID = process.env.ALLOWED_THREAD_ID || '';

const PREFIX = '!check';

// Maksimal IP yang dites bersamaan
const MAX_CONCURRENT = 20;

// Timeout setiap IP
const TIMEOUT = 12000;

// Host/SNI yang digunakan ketika mengetes IP Cloudflare
const TRACE_HOST = 'speed.cloudflare.com';

// ============================================================
// VALIDASI TOKEN
// ============================================================

if (!BOT_TOKEN) {
    console.error('ERROR: BOT_TOKEN belum diset di environment.');
    process.exit(1);
}

// ============================================================
// TELEGRAM
// ============================================================

const bot = new Telegraf(BOT_TOKEN);

// ============================================================
// LOG
// ============================================================

function log(message) {
    console.log(`[CF-TRACE] ${message}`);
}

// ============================================================
// ACCESS CONTROL
// ============================================================

function isAllowed(ctx) {
    if (ALLOWED_CHAT_ID) {
        const chatId = String(ctx.chat?.id || '');

        if (chatId !== String(ALLOWED_CHAT_ID)) {
            return false;
        }
    }

    if (ALLOWED_THREAD_ID) {
        const threadId = String(
            ctx.message?.message_thread_id || ''
        );

        if (threadId !== String(ALLOWED_THREAD_ID)) {
            return false;
        }
    }

    return true;
}

// ============================================================
// HTML ESCAPE
// ============================================================

function escapeHtml(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

// ============================================================
// PARSE IP:PORT
// ============================================================

function parseTarget(input) {
    let value = String(input || '').trim();

    if (!value) {
        return null;
    }

    // Hapus protocol kalau ada
    value = value.replace(/^https?:\/\//i, '');

    // Hapus path
    value = value.split('/')[0];

    // IPv6:
    // [2606:4700::1]:443
    const ipv6Match = value.match(
        /^\[([0-9a-fA-F:]+)\](?::(\d+))?$/
    );

    if (ipv6Match) {
        const ip = ipv6Match[1];
        const port = Number(ipv6Match[2] || 443);

        if (
            !Number.isInteger(port) ||
            port < 1 ||
            port > 65535
        ) {
            return null;
        }

        return {
            ip,
            port,
            display: `[${ip}]:${port}`,
            urlHost: `[${ip}]`
        };
    }

    // IPv4 / hostname:
    // 1.2.3.4:443
    const match = value.match(
        /^([^:]+)(?::(\d+))?$/
    );

    if (!match) {
        return null;
    }

    const ip = match[1];
    const port = Number(match[2] || 443);

    if (
        !Number.isInteger(port) ||
        port < 1 ||
        port > 65535
    ) {
        return null;
    }

    return {
        ip,
        port,
        display: `${ip}:${port}`,
        urlHost: ip
    };
}

// ============================================================
// PARSE CLOUDFLARE TRACE
// ============================================================

function parseTrace(body) {
    const result = {};

    for (const line of String(body || '').split(/\r?\n/)) {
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

// ============================================================
// TEST ONE IP:PORT
// ============================================================

async function checkTarget(target) {
    const start = Date.now();

    const parsed = parseTarget(target);

    if (!parsed) {
        return {
            target,
            live: false,
            reason: 'FORMAT',
            latency: 0
        };
    }

    const url =
        `https://${parsed.urlHost}:${parsed.port}/cdn-cgi/trace`;

    try {
        /*
         * Penting:
         *
         * URL menunjuk langsung ke IP target.
         *
         * Host header tetap:
         * speed.cloudflare.com
         *
         * SNI TLS juga:
         * speed.cloudflare.com
         *
         * Ini adalah mekanisme utama bot versi awal
         * untuk mengetes IP Cloudflare.
         */

        const agent = new https.Agent({
            keepAlive: false,

            // SNI
            servername: TRACE_HOST,

            // Karena koneksi langsung ke IP tetapi
            // sertifikatnya milik speed.cloudflare.com.
            rejectUnauthorized: false,

            family: parsed.ip.includes(':') ? 6 : 4
        });

        const response = await axios.get(url, {
            timeout: TIMEOUT,

            httpsAgent: agent,

            maxRedirects: 0,

            validateStatus: () => true,

            headers: {
                Host: TRACE_HOST,

                'User-Agent':
                    'Mozilla/5.0 ' +
                    '(Linux; Android 13) ' +
                    'AppleWebKit/537.36 ' +
                    '(KHTML, like Gecko) ' +
                    'Chrome/131.0 Mobile Safari/537.36',

                Accept:
                    'text/plain,text/html;q=0.9,*/*;q=0.8',

                Connection: 'close'
            },

            responseType: 'text'
        });

        const latency = Date.now() - start;

        const body = String(response.data || '');

        const trace = parseTrace(body);

        /*
         * Cloudflare /cdn-cgi/trace normalnya menghasilkan
         * beberapa field seperti:
         *
         * ip=
         * loc=
         * colo=
         * tls=
         *
         * Jangan hanya mengandalkan status HTTP.
         */

        const hasTrace =
            Object.keys(trace).length > 0 &&
            (
                trace.ip !== undefined ||
                trace.colo !== undefined ||
                trace.loc !== undefined
            );

        const live =
            response.status >= 200 &&
            response.status < 400 &&
            hasTrace;

        if (live) {
            return {
                target: parsed.display,
                live: true,
                status: response.status,
                latency,
                trace,
                reason: 'OK'
            };
        }

        return {
            target: parsed.display,
            live: false,
            status: response.status,
            latency,
            trace,
            reason: hasTrace
                ? 'HTTP_ERROR'
                : 'NOT_CLOUDFLARE_TRACE'
        };

    } catch (error) {
        const latency = Date.now() - start;

        let reason = error.code || error.message;

        if (
            error.code === 'ECONNREFUSED'
        ) {
            reason = 'CONNECTION_REFUSED';
        } else if (
            error.code === 'ECONNRESET'
        ) {
            reason = 'CONNECTION_RESET';
        } else if (
            error.code === 'ETIMEDOUT' ||
            error.code === 'ESOCKETTIMEDOUT'
        ) {
            reason = 'TIMEOUT';
        } else if (
            error.code === 'ENOTFOUND'
        ) {
            reason = 'NOT_FOUND';
        }

        return {
            target: parsed.display,
            live: false,
            latency,
            reason
        };
    }
}

// ============================================================
// CONCURRENT QUEUE
// ============================================================

async function checkMany(targets, onResult) {
    const results = new Array(targets.length);

    let nextIndex = 0;

    async function worker() {
        while (true) {
            const index = nextIndex++;

            if (index >= targets.length) {
                return;
            }

            const result = await checkTarget(
                targets[index]
            );

            results[index] = result;

            if (onResult) {
                await onResult(
                    result,
                    index,
                    targets.length
                );
            }
        }
    }

    const workerCount = Math.min(
        MAX_CONCURRENT,
        targets.length
    );

    const workers = [];

    for (let i = 0; i < workerCount; i++) {
        workers.push(worker());
    }

    await Promise.all(workers);

    return results;
}

// ============================================================
// FORMAT RESULT
// ============================================================

function formatResult(result) {
    if (result.live) {
        const trace = result.trace || {};

        const lines = [];

        lines.push(
            `🟢 <b>LIVE</b> <code>${escapeHtml(result.target)}</code>`
        );

        lines.push(
            `HTTP: <code>${escapeHtml(result.status)}</code> | ` +
            `Ping: <code>${escapeHtml(result.latency)} ms</code>`
        );

        if (trace.ip) {
            lines.push(
                `IP: <code>${escapeHtml(trace.ip)}</code>`
            );
        }

        if (trace.loc) {
            lines.push(
                `LOC: <code>${escapeHtml(trace.loc)}</code>`
            );
        }

        if (trace.colo) {
            lines.push(
                `COLO: <code>${escapeHtml(trace.colo)}</code>`
            );
        }

        if (trace.tls) {
            lines.push(
                `TLS: <code>${escapeHtml(trace.tls)}</code>`
            );
        }

        return lines.join('\n');
    }

    return (
        `🔴 <b>DEAD</b> ` +
        `<code>${escapeHtml(result.target)}</code>\n` +
        `Reason: <code>${escapeHtml(result.reason)}</code>` +
        (
            result.status
                ? ` | HTTP: <code>${escapeHtml(result.status)}</code>`
                : ''
        ) +
        ` | ${escapeHtml(result.latency)} ms`
    );
}

// ============================================================
// /START
// ============================================================

bot.start(async (ctx) => {
    if (!isAllowed(ctx)) {
        return;
    }

    await ctx.reply(
        [
            '<b>CF-TRACE BOT</b>',
            '',
            'Gunakan:',
            '<code>!check 1.2.3.4:443</code>',
            '',
            'Bisa mengirim beberapa IP sekaligus.'
        ].join('\n'),
        {
            parse_mode: 'HTML'
        }
    );
});

// ============================================================
// /HELP
// ============================================================

bot.help(async (ctx) => {
    if (!isAllowed(ctx)) {
        return;
    }

    await ctx.reply(
        [
            '<b>CF-TRACE BOT</b>',
            '',
            '<code>!check 1.2.3.4:443</code>',
            '',
            'Contoh multi-IP:',
            '<code>!check',
            '1.1.1.1:443',
            '1.0.0.1:443',
            '8.8.8.8:443',
            '</code>'
        ].join('\n'),
        {
            parse_mode: 'HTML'
        }
    );
});

// ============================================================
// MAIN COMMAND
// ============================================================

bot.on('text', async (ctx) => {
    try {
        if (!isAllowed(ctx)) {
            return;
        }

        const text =
            ctx.message?.text?.trim() || '';

        if (!text) {
            return;
        }

        if (
            !text
                .toLowerCase()
                .startsWith(PREFIX)
        ) {
            return;
        }

        let payload =
            text.slice(PREFIX.length).trim();

        if (!payload) {
            await ctx.reply(
                [
                    '<b>Masukkan IP:PORT.</b>',
                    '',
                    '<code>!check 1.2.3.4:443</code>'
                ].join('\n'),
                {
                    parse_mode: 'HTML'
                }
            );

            return;
        }

        /*
         * Mendukung:
         *
         * !check 1.1.1.1:443
         *
         * maupun:
         *
         * !check
         * 1.1.1.1:443
         * 1.0.0.1:443
         *
         * maupun beberapa target dipisahkan spasi.
         */

        const targets = payload
            .split(/[\s,]+/)
            .map(x => x.trim())
            .filter(Boolean);

        if (!targets.length) {
            return;
        }

        // Batasi maksimum 20 target per command.
        const selectedTargets =
            targets.slice(0, 20);

        const ignored =
            targets.length - selectedTargets.length;

        log(
            `Checking ${selectedTargets.length} target(s)`
        );

        const initialText = [
            '<b>CF-TRACE HUNTER</b>',
            '',
            `Target: <code>${selectedTargets.length}</code>`,
            `Concurrency: <code>${MAX_CONCURRENT}</code>`,
            '',
            '⏳ Memulai pengecekan...'
        ].join('\n');

        const statusMessage =
            await ctx.reply(initialText, {
                parse_mode: 'HTML'
            });

        const results = [];

        let completed = 0;

        /*
         * Update Telegram secara berkala.
         * Jangan edit setiap IP karena Telegram bisa
         * terkena rate limit.
         */

        let lastEdit = 0;

        await checkMany(
            selectedTargets,
            async (result) => {
                results.push(result);

                completed++;

                const now = Date.now();

                if (
                    completed === selectedTargets.length ||
                    now - lastEdit >= 1000
                ) {
                    lastEdit = now;

                    try {
                        await ctx.telegram.editMessageText(
                            ctx.chat.id,
                            statusMessage.message_id,
                            undefined,
                            [
                                '<b>CF-TRACE HUNTER</b>',
                                '',
                                `Progress: <code>${completed}/${selectedTargets.length}</code>`,
                                '',
                                '🟢 LIVE: <code>' +
                                results.filter(
                                    x => x.live
                                ).length +
                                '</code>',
                                '🔴 DEAD: <code>' +
                                results.filter(
                                    x => !x.live
                                ).length +
                                '</code>',
                                '',
                                '⏳ Scanning...'
                            ].join('\n'),
                            {
                                parse_mode: 'HTML'
                            }
                        );
                    } catch (_) {
                        // Abaikan error edit sementara.
                    }
                }
            }
        );

        const live =
            results.filter(x => x.live);

        const dead =
            results.filter(x => !x.live);

        const output = [];

        output.push(
            '<b>CF-TRACE RESULT</b>'
        );

        output.push('');

        output.push(
            `Total: <code>${selectedTargets.length}</code>`
        );

        output.push(
            `🟢 LIVE: <code>${live.length}</code>`
        );

        output.push(
            `🔴 DEAD: <code>${dead.length}</code>`
        );

        if (ignored > 0) {
            output.push(
                `⚠️ Diabaikan: <code>${ignored}</code>`
            );
        }

        output.push('');
        output.push('<b>HASIL:</b>');
        output.push('');

        /*
         * LIVE ditampilkan terlebih dahulu.
         */

        for (const result of live) {
            output.push(
                formatResult(result)
            );

            output.push('');
        }

        for (const result of dead) {
            output.push(
                formatResult(result)
            );

            output.push('');
        }

        /*
         * Telegram message limit sekitar 4096 karakter.
         * Kalau terlalu panjang, pecah menjadi beberapa pesan.
         */

        const finalText =
            output.join('\n');

        await ctx.telegram.editMessageText(
            ctx.chat.id,
            statusMessage.message_id,
            undefined,
            finalText.slice(0, 4000),
            {
                parse_mode: 'HTML'
            }
        );

        if (finalText.length > 4000) {
            const remaining =
                finalText.slice(4000);

            for (
                let i = 0;
                i < remaining.length;
                i += 4000
            ) {
                await ctx.reply(
                    remaining.slice(i, i + 4000),
                    {
                        parse_mode: 'HTML'
                    }
                );
            }
        }

        log(
            `Selesai. LIVE=${live.length}, DEAD=${dead.length}`
        );

    } catch (error) {
        console.error(
            '[CF-TRACE] Handler error:',
            error
        );

        try {
            await ctx.reply(
                `<b>ERROR:</b> <code>${escapeHtml(error.message)}</code>`,
                {
                    parse_mode: 'HTML'
                }
            );
        } catch (_) {
            // Tidak melakukan apa-apa.
        }
    }
});

// ============================================================
// TELEGRAM ERROR
// ============================================================

bot.catch((error, ctx) => {
    console.error(
        `[CF-TRACE] Telegram update error ` +
        `${ctx?.update?.update_id || ''}:`,
        error
    );
});

// ============================================================
// START
// ============================================================

async function startBot() {
    try {
        console.log('');
        console.log('========================================');
        console.log('CF-TRACE BOT');
        console.log('========================================');

        console.log(
            '1. Bot masuk ke proses startup.'
        );

        console.log(
            '2. Mengecek koneksi Telegram API...'
        );

        const me =
            await bot.telegram.getMe();

        console.log(
            '3. Telegram API TERJANGKAU.'
        );

        console.log(
            `4. Bot: @${me.username}`
        );

        console.log(
            `5. Bot ID: ${me.id}`
        );

        console.log(
            `6. Max concurrency: ${MAX_CONCURRENT}`
        );

        console.log(
            `7. Trace Host: ${TRACE_HOST}`
        );

        console.log(
            '8. Memulai polling Telegram...'
        );

        await bot.launch({
            dropPendingUpdates: true
        });

        console.log(
            '9. POLLING AKTIF.'
        );

        console.log(
            '10. Bot siap menerima !check IP:PORT.'
        );

        console.log('');
        console.log(
            'Contoh: !check 1.1.1.1:443'
        );
        console.log('');

    } catch (error) {
        console.error('');
        console.error(
            'BOT GAGAL START:'
        );
        console.error(error);
        console.error('');

        process.exit(1);
    }
}

// ============================================================
// SHUTDOWN
// ============================================================

function shutdown(signal) {
    console.log(
        `[CF-TRACE] ${signal} diterima.`
    );

    try {
        bot.stop(signal);
    } catch (error) {
        console.error(
            '[CF-TRACE] Stop error:',
            error.message
        );
    }

    process.exit(0);
}

process.once(
    'SIGINT',
    () => shutdown('SIGINT')
);

process.once(
    'SIGTERM',
    () => shutdown('SIGTERM')
);

// ============================================================
// RUN
// ============================================================

startBot();
