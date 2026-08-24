const { Telegraf } = require('telegraf');
const axios = require('axios');
const https = require('https');

const BOT_TOKEN = process.env.BOT_TOKEN;
const ALLOWED_CHAT_ID = process.env.ALLOWED_CHAT_ID;
const ALLOWED_THREAD_ID = process.env.ALLOWED_THREAD_ID;

const PREFIX = '!check';

if (!BOT_TOKEN) {
  throw new Error('BOT_TOKEN belum diset di environment');
}

const bot = new Telegraf(BOT_TOKEN);
