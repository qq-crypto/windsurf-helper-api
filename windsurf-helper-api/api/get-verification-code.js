// api/get-verification-code.js
// 使用 QQ IMAP 从邮箱中拉取 Windsurf 验证码，并可选记录到 Supabase。

import Imap from 'imap';
import { simpleParser } from 'mailparser';

const {
  QQ_EMAIL,
  QQ_AUTH_CODE,
  SUPABASE_URL,
  SUPABASE_KEY
} = process.env;

// 基本 IMAP 配置（QQ 邮箱）
const IMAP_CONFIG = {
  user: QQ_EMAIL,
  password: QQ_AUTH_CODE,
  host: 'imap.qq.com',
  port: 993,
  tls: true
};

// 轮询相关配置（与文档推荐值一致）
const POLL_INTERVAL_MS = 5000;   // 每 5 秒检查一次
const TIMEOUT_MS = 120000;       // 最长等待 2 分钟

// 工具：连接 IMAP
function connectImap() {
  return new Promise((resolve, reject) => {
    const imap = new Imap(IMAP_CONFIG);

    imap.once('ready', () => resolve(imap));
    imap.once('error', (err) => reject(err));

    imap.connect();
  });
}

// 工具：打开 INBOX
function openInbox(imap) {
  return new Promise((resolve, reject) => {
    imap.openBox('INBOX', false, (err, box) => {
      if (err) return reject(err);
      resolve(box);
    });
  });
}

// 工具：搜索邮件
function searchMessages(imap, criteria) {
  return new Promise((resolve, reject) => {
    imap.search(criteria, (err, results) => {
      if (err) return reject(err);
      resolve(results || []);
    });
  });
}

// 工具：按 UID 获取并解析邮件
function fetchMessageByUid(imap, uid) {
  return new Promise((resolve, reject) => {
    const fetcher = imap.fetch(uid, { bodies: '', markSeen: true });
    let raw = '';

    fetcher.on('message', (msg) => {
      msg.on('body', (stream) => {
        stream.on('data', (chunk) => {
          raw += chunk.toString('utf8');
        });
      });
    });

    fetcher.once('error', (err) => reject(err));

    fetcher.once('end', () => {
      simpleParser(raw)
        .then((parsed) => resolve(parsed))
        .catch((err) => reject(err));
    });
  });
}

// 工具：从邮件内容里提取 6 位数字验证码
function extractCodeFromMail(mail) {
  const text =
    mail.text ||
    (mail.html ? mail.html.replace(/<[^>]+>/g, ' ') : '') ||
    '';

  // 简单规则：抓取第一个连续 6 位数字
  const match = text.match(/(\d{6})/);
  return match ? match[1] : null;
}

// 可选：把验证码写入 Supabase verification_logs
async function logToSupabase({ sessionId, email, code, subject, receivedAt }) {
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    return;
  }

  try {
    const resp = await fetch(`${SUPABASE_URL}/rest/v1/verification_logs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
        Prefer: 'return=minimal'
      },
      body: JSON.stringify([
        {
          session_id: sessionId,
          email,
          code,
          subject,
          received_at: receivedAt,
          created_at: new Date().toISOString()
        }
      ])
    });

    if (!resp.ok) {
      console.warn(
        '[Supabase] 写入 verification_logs 失败:',
        resp.status,
        await resp.text()
      );
    }
  } catch (err) {
    console.warn('[Supabase] 写入 verification_logs 出错:', err.message);
  }
}

// 核心：在 IMAP 中轮询查找验证码
async function findVerificationCode(email, sessionId) {
  const imap = await connectImap();

  try {
    await openInbox(imap);

    const deadline = Date.now() + TIMEOUT_MS;

    while (Date.now() < deadline) {
      // 仅检查最近 1 小时的未读邮件，并且收件人包含 email
      const since = new Date(Date.now() - 60 * 60 * 1000);

      const uids = await searchMessages(imap, [
        'UNSEEN',
        ['TO', email],
        ['SINCE', since]
      ]);

      if (uids.length > 0) {
        // 取最新一封
        const latestUid = uids[uids.length - 1];
        const mail = await fetchMessageByUid(imap, latestUid);

        const code = extractCodeFromMail(mail);
        if (code) {
          const subject = mail.subject || '';
          const receivedAt = mail.date
            ? mail.date.toISOString()
            : new Date().toISOString();

          // 可选：写入 Supabase 日志
          await logToSupabase({
            sessionId,
            email,
            code,
            subject,
            receivedAt
          });

          return {
            code,
            subject,
            receivedAt
          };
        }
      }

      // 未找到则等待一段时间再试
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }

    return null; // 超时未找到
  } finally {
    try {
      imap.end();
    } catch {
      // ignore
    }
  }
}

// Vercel Serverless 入口
export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({
      success: false,
      message: 'Method Not Allowed, use POST'
    });
  }

  if (!QQ_EMAIL || !QQ_AUTH_CODE) {
    return res.status(500).json({
      success: false,
      message: '缺少 QQ_EMAIL 或 QQ_AUTH_CODE 环境变量'
    });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      body = {};
    }
  }

  const email = body?.email;
  const sessionId = body?.session_id || body?.sessionId;

  if (!email || !sessionId) {
    return res.status(400).json({
      success: false,
      message: '缺少 email 或 session_id'
    });
  }

  try {
    const result = await findVerificationCode(email, sessionId);

    if (!result) {
      return res.status(408).json({
        success: false,
        message: '在指定时间内未收到验证码',
        email,
        session_id: sessionId
      });
    }

    return res.status(200).json({
      success: true,
      email,
      session_id: sessionId,
      code: result.code,
      subject: result.subject,
      received_at: result.receivedAt
    });
  } catch (err) {
    console.error('[API] 获取验证码失败:', err);
    return res.status(500).json({
      success: false,
      message: '内部错误：' + err.message
    });
  }
}