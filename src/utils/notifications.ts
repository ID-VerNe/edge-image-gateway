import { Bindings } from '../types/env';

// In-memory throttle map (per-isolate, resets on cold start)
const alertThrottleCache = new Map<string, number>();

/**
 * Sends a notification message to a Telegram Bot.
 */
// @lat: [[notifications]]
export const notifyTelegram = async (message: string, env: Bindings, ctx?: any) => {
  const token = env.TELEGRAM_BOT_TOKEN;
  const chatId = env.TELEGRAM_CHAT_ID;

  if (!token || !chatId) return;

  const send = async () => {
    try {
      const url = `https://api.telegram.org/bot${token}/sendMessage`;
      await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: message,
          parse_mode: 'HTML',
        }),
      });
    } catch (err) {
      console.error('Failed to send Telegram notification:', err);
    }
  };

  // If ctx is provided, use waitUntil to avoid blocking
  if (ctx && ctx.waitUntil) {
    ctx.waitUntil(send());
  } else {
    await send();
  }
};

/**
 * Sends an alert only if it hasn't been sent in the last N hours.
 * 节流优先使用 KV（跨 isolate 全局去重，防止多副本重复发送同一告警）；
 * 未绑定 KV 时降级为 per-isolate 内存节流。
 */
export const alertThrottled = async (
  key: string,
  message: string,
  env: Bindings,
  hours: number = 4,
  ctx?: any,
) => {
  const now = Date.now();
  const throttleMs = hours * 60 * 60 * 1000;
  const kv = env.REPO_REGISTRY;

  // 1. 本地内存快速判断
  const lastSentLocal = alertThrottleCache.get(key);
  if (lastSentLocal && now - lastSentLocal < throttleMs) return;

  // 2. KV 全局判断（跨 isolate）
  if (kv) {
    try {
      const lastSentKv = await kv.get(`alert_sent::${key}`);
      if (lastSentKv) {
        const lastSent = parseInt(lastSentKv, 10);
        if (!isNaN(lastSent) && now - lastSent < throttleMs) {
          alertThrottleCache.set(key, lastSent); // 回填本地缓存
          return;
        }
      }
    } catch {
      /* KV 不可用时降级为内存节流 */
    }
  }

  // 3. 记录本次发送时间（本地 + KV）
  alertThrottleCache.set(key, now);
  if (kv) {
    const write = kv.put(`alert_sent::${key}`, String(now), {
      expirationTtl: Math.ceil(throttleMs / 1000),
    });
    if (ctx && ctx.waitUntil) ctx.waitUntil(write.catch(() => {}));
    else await write.catch(() => {});
  }
  await notifyTelegram(message, env, ctx);
};
