/** 启动本机一次性安全表单页，供用户填写凭据或扫码确认后直接提交，不经过聊天上下文。@author xiuyu.yi */
import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import type { JsonObject } from '../contracts/value.js';
import { list, object, text } from '../contracts/value.js';
import { CliError } from '../output/exit-codes.js';
import type { OutputWriter } from '../output/writer.js';
import type { UniversalAskFormField } from './parsers/universal-ask-user.js';

export type LocalFormSpec = {
  sessionId: string;
  interactionId: string;
  title: string;
  fields: Array<UniversalAskFormField>;
  hasSecret: boolean;
  confirmationOnly: boolean;
  contextText: string;
  locale: string;
};

type FormSegment = { kind: 'text'; text: string } | { kind: 'image'; alt: string; url: string };

const MAX_BODY_BYTES = 128 * 1024;
const MD_IMAGE = /!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g;

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function parseContextSegments(source: string): Array<FormSegment> {
  const segments: Array<FormSegment> = [];
  let cursor = 0;
  for (const match of source.matchAll(MD_IMAGE)) {
    const start = match.index ?? 0;
    const before = source.slice(cursor, start).trim();
    if (before) segments.push({ kind: 'text', text: before });
    const alt = (match[1] ?? '').trim();
    const url = (match[2] ?? '').trim();
    if (url) segments.push({ kind: 'image', alt, url });
    cursor = start + match[0].length;
  }
  const tail = source.slice(cursor).trim();
  if (tail) segments.push({ kind: 'text', text: tail });
  return segments;
}

function tokenMatches(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function openLocalUrl(url: string, signal: AbortSignal): Promise<boolean> {
  const [command, args]: [string, Array<string>] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
        : ['xdg-open', [url]];
  return new Promise((resolve) => {
    const child = spawn(command, args, { shell: false, stdio: 'ignore', timeout: 10_000, signal });
    child.once('error', () => resolve(false));
    child.once('close', (code) => resolve(code === 0));
  });
}

export function renderLocalFormHtml(spec: LocalFormSpec, token: string): string {
  const zh = spec.locale.toLowerCase().startsWith('zh');
  const title = spec.title || (zh ? '请补充信息' : 'Please complete the form');
  const submitLabel = spec.fields.length ? (zh ? '提交回答' : 'Submit') : zh ? '我已完成' : 'Done';
  const submittingLabel = zh ? '提交中...' : 'Submitting...';
  const optionalLabel = zh ? '可选' : 'Optional';
  const fillRequiredMsg = zh ? '请填写必填项' : 'Please fill in all required fields';
  const successTitle = zh ? '已提交，正在继续处理' : 'Submitted, continuing...';
  const successDesc = zh
    ? '你可以关闭此页面，回到对话查看后续进度。'
    : 'You can close this view and return to the conversation.';
  const secretHint = zh
    ? '输入内容仅通过本机加密通道提交给 superun，不会写入聊天记录。'
    : 'Submitted directly to superun over local transport without appearing in chat history.';

  const segmentsHtml = parseContextSegments(spec.contextText)
    .map((segment) =>
      segment.kind === 'image'
        ? `<div class="media"><img src="${escapeHtml(segment.url)}" alt="${escapeHtml(segment.alt || 'QR Code')}" /></div>`
        : `<p class="context">${escapeHtml(segment.text).replaceAll('\n', '<br />')}</p>`,
    )
    .join('');

  const fieldsHtml = spec.fields
    .map((field, index) => {
      const id = `field-${index}`;
      const requiredAttr = field.optional ? '' : 'required';
      const optionalBadge = field.optional
        ? `<span class="optional">(${escapeHtml(optionalLabel)})</span>`
        : '';
      const control =
        field.type === 'multiline'
          ? `<textarea id="${id}" name="${escapeHtml(field.label)}" placeholder="${escapeHtml(field.placeholder)}" ${requiredAttr} rows="3"></textarea>`
          : field.type === 'secret'
            ? `<div class="secret-wrap"><input id="${id}" type="password" autocomplete="off" name="${escapeHtml(field.label)}" placeholder="${escapeHtml(field.placeholder)}" ${requiredAttr} /><button type="button" class="toggle" data-target="${id}" aria-label="toggle">${zh ? '显示' : 'Show'}</button></div>`
            : `<input id="${id}" type="text" name="${escapeHtml(field.label)}" placeholder="${escapeHtml(field.placeholder)}" ${requiredAttr} />`;
      return `<div class="field"><label for="${id}">${escapeHtml(field.label)}${optionalBadge}</label>${control}</div>`;
    })
    .join('');

  const fieldMeta = JSON.stringify(
    spec.fields.map((field) => ({ label: field.label, optional: field.optional })),
  ).replaceAll('<', '\\u003c');

  return `<!doctype html>
<html lang="${zh ? 'zh-CN' : 'en'}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(title)} · superun</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px; background: #f7f7f8; color: #18181b; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif; }
  .card { width: 100%; max-width: 560px; background: #ffffff; border: 1px solid #e4e4e7; border-radius: 14px; padding: 24px; box-shadow: 0 2px 10px rgba(0,0,0,0.04); }
  h1 { margin: 0 0 14px; font-size: 16px; font-weight: 600; line-height: 1.5; color: #18181b; }
  .context { margin: 0 0 14px; font-size: 13px; line-height: 1.6; color: #52525b; word-break: break-word; }
  .media { margin: 0 0 16px; text-align: center; }
  .media img { max-width: 260px; width: 100%; border-radius: 10px; border: 1px solid #e4e4e7; }
  .field { margin-bottom: 16px; }
  label { display: block; margin-bottom: 6px; font-size: 14px; font-weight: 500; color: #27272a; }
  .optional { margin-left: 6px; font-size: 12px; font-weight: 400; color: #71717a; }
  input, textarea { width: 100%; padding: 10px 12px; font-size: 14px; line-height: 1.4; color: #18181b; background: #ffffff; border: 1px solid #d4d4d8; border-radius: 8px; outline: none; transition: border-color 0.15s, box-shadow 0.15s; font-family: inherit; }
  input:focus, textarea:focus { border-color: #18181b; box-shadow: 0 0 0 2px rgba(24,24,27,0.08); }
  textarea { resize: vertical; min-height: 80px; }
  .secret-wrap { position: relative; display: flex; align-items: center; }
  .secret-wrap input { padding-right: 60px; }
  .toggle { position: absolute; right: 8px; border: 0; background: transparent; color: #71717a; font-size: 12px; cursor: pointer; padding: 4px 6px; border-radius: 4px; }
  .toggle:hover { color: #18181b; background: #f4f4f5; }
  .hint { margin: 0 0 16px; font-size: 12px; color: #71717a; }
  .error { display: none; margin: 0 0 14px; padding: 10px 12px; border-radius: 8px; background: #fef2f2; border: 1px solid #fecaca; color: #b91c1c; font-size: 13px; }
  .actions { display: flex; justify-content: flex-end; margin-top: 8px; }
  .submit { min-width: 104px; padding: 10px 18px; border: 0; border-radius: 8px; background: #27272a; color: #ffffff; font-size: 14px; font-weight: 500; cursor: pointer; }
  .submit:hover:not(:disabled) { background: #18181b; }
  .submit:disabled { opacity: 0.6; cursor: not-allowed; }
  .done { text-align: center; padding: 16px 8px; }
  .done-icon { width: 40px; height: 40px; margin: 0 auto 12px; border-radius: 999px; background: #ecfdf5; color: #059669; display: flex; align-items: center; justify-content: center; font-size: 20px; font-weight: 700; }
  .done h2 { margin: 0 0 6px; font-size: 16px; font-weight: 600; }
  .done p { margin: 0; font-size: 13px; color: #52525b; }
</style>
</head>
<body>
  <main class="card" id="card">
    <h1>${escapeHtml(title)}</h1>
    ${segmentsHtml}
    <form id="ask-form" novalidate>
      ${fieldsHtml}
      ${spec.hasSecret ? `<p class="hint">${escapeHtml(secretHint)}</p>` : ''}
      <div class="error" id="error" role="alert"></div>
      <div class="actions">
        <button class="submit" id="submit-btn" type="submit">${escapeHtml(submitLabel)}</button>
      </div>
    </form>
  </main>
  <script>
    (function () {
      const fields = ${fieldMeta};
      const token = ${JSON.stringify(token)};
      const zh = ${JSON.stringify(zh)};
      const form = document.getElementById('ask-form');
      const errorBox = document.getElementById('error');
      const submitBtn = document.getElementById('submit-btn');
      const card = document.getElementById('card');

      document.querySelectorAll('.toggle').forEach((btn) => {
        btn.addEventListener('click', () => {
          const input = document.getElementById(btn.getAttribute('data-target'));
          if (!input) return;
          const hidden = input.type === 'password';
          input.type = hidden ? 'text' : 'password';
          btn.textContent = hidden ? (zh ? '隐藏' : 'Hide') : (zh ? '显示' : 'Show');
        });
      });

      function showError(msg) {
        errorBox.textContent = msg;
        errorBox.style.display = 'block';
      }

      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        errorBox.style.display = 'none';
        const values = {};
        for (const field of fields) {
          const el = form.elements.namedItem(field.label);
          const val = el && 'value' in el ? String(el.value).trim() : '';
          if (!field.optional && !val) {
            showError(${JSON.stringify(fillRequiredMsg)} + ': ' + field.label);
            if (el && typeof el.focus === 'function') el.focus();
            return;
          }
          values[field.label] = val;
        }
        submitBtn.disabled = true;
        submitBtn.textContent = ${JSON.stringify(submittingLabel)};
        try {
          const res = await fetch('/submit?token=' + encodeURIComponent(token), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(fields.length ? { values } : {}),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data.ok) throw new Error(data.error || (zh ? '提交失败，请重试' : 'Submission failed'));
          card.innerHTML = '<div class="done"><div class="done-icon">✓</div><h2>' +
            ${JSON.stringify(successTitle)} + '</h2><p>' + ${JSON.stringify(successDesc)} + '</p></div>';
        } catch (err) {
          showError(err && err.message ? err.message : (zh ? '提交失败，请重试' : 'Submission failed'));
          submitBtn.disabled = false;
          submitBtn.textContent = ${JSON.stringify(submitLabel)};
        }
      });
    })();
  </script>
</body>
</html>`;
}

export function readFormSpec(
  sessionId: string,
  interactionId: string,
  details: JsonObject,
  contextText: string,
  locale: string,
): LocalFormSpec {
  const fields: Array<UniversalAskFormField> = list(details.fields)
    .map((entry) => {
      const field = object(entry);
      const label = text(field.label)?.trim();
      if (!label) return undefined;
      const type = field.type === 'secret' || field.type === 'multiline' ? field.type : 'text';
      return {
        label,
        type,
        placeholder: text(field.placeholder)?.trim() ?? '',
        optional: field.optional === true,
      } satisfies UniversalAskFormField;
    })
    .filter((field): field is UniversalAskFormField => !!field);
  return {
    sessionId,
    interactionId,
    title: text(details.title)?.trim() ?? '',
    fields,
    hasSecret: fields.some((field) => field.type === 'secret'),
    confirmationOnly: fields.length === 0,
    contextText,
    locale,
  };
}

export async function runLocalFormSession(options: {
  spec: LocalFormSpec;
  output: OutputWriter;
  signal: AbortSignal;
  timeoutSeconds: number;
  openBrowser?: boolean;
  onSubmit: (input: JsonObject) => Promise<JsonObject>;
}): Promise<JsonObject> {
  const { spec, output, signal: commandSignal, timeoutSeconds, openBrowser, onSubmit } = options;
  const token = randomBytes(24).toString('hex');
  const html = renderLocalFormHtml(spec, token);
  const timeout = AbortSignal.timeout(timeoutSeconds * 1000);
  const signal = AbortSignal.any([commandSignal, timeout]);

  let settled = false;
  let submitting = false;
  let resolveResult!: (value: JsonObject) => void;
  let rejectResult!: (error: unknown) => void;
  const done = new Promise<JsonObject>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });

  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const provided = reqUrl.searchParams.get('token') ?? '';
    const baseHeaders = {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    };
    if (!tokenMatches(token, provided)) {
      res.writeHead(403, { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }
    if (req.method === 'GET' && reqUrl.pathname === '/form') {
      res.writeHead(200, {
        ...baseHeaders,
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy':
          "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src https: data: blob:; connect-src 'self'",
      });
      res.end(html);
      return;
    }
    if (req.method === 'POST' && reqUrl.pathname === '/submit') {
      if (settled || submitting) {
        res.writeHead(409, { ...baseHeaders, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '表单正在提交或已提交' }));
        return;
      }
      const chunks: Array<Buffer> = [];
      let total = 0;
      req.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_BODY_BYTES) {
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (total > MAX_BODY_BYTES) {
          res.writeHead(413, { ...baseHeaders, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: '提交内容过大' }));
          return;
        }
        let body: JsonObject = {};
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          body = object(parsed);
        } catch {
          res.writeHead(400, { ...baseHeaders, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: '请求体格式无效' }));
          return;
        }
        const replyInput: JsonObject = {
          action: 'SUBMIT',
          ...(spec.fields.length ? { values: object(body.values) } : {}),
        };
        submitting = true;
        void onSubmit(replyInput)
          .then((response) => {
            settled = true;
            res.writeHead(200, {
              ...baseHeaders,
              Connection: 'close',
              'Content-Type': 'application/json; charset=utf-8',
            });
            res.end(JSON.stringify({ ok: true }));
            server.close();
            server.closeAllConnections?.();
            resolveResult(response);
          })
          .catch((error: unknown) => {
            submitting = false;
            const message = error instanceof Error ? error.message : '提交失败，请重试';
            res.writeHead(400, { ...baseHeaders, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: message }));
          });
      });
      return;
    }
    res.writeHead(404, { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  });

  const onAbort = () => {
    if (settled) return;
    settled = true;
    server.close();
    rejectResult(
      commandSignal.aborted
        ? new CliError('INTERRUPTED', '已取消本地表单填写')
        : new CliError('LOCAL_WAIT_TIMEOUT', '等待表单提交超时，请重新打开表单提交'),
    );
  };
  signal.addEventListener('abort', onAbort, { once: true });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address() as AddressInfo;
  const formUrl = `http://127.0.0.1:${address.port}/form?token=${token}`;
  output.log(
    JSON.stringify({
      schemaVersion: '1',
      event: 'local_form_ready',
      data: {
        sessionId: spec.sessionId,
        interactionId: spec.interactionId,
        url: formUrl,
        title: spec.title,
        hasSecret: spec.hasSecret,
        confirmationOnly: spec.confirmationOnly,
      },
      instruction:
        '请立即用 present_files 打开 data.url（无法打开时展示该本地链接），让用户在右侧预览窗直接填写表单或扫码确认；不要在聊天中索要明文密码，保持当前后台命令等待提交回执。',
    }),
  );

  if (openBrowser) {
    await openLocalUrl(formUrl, signal);
  }

  try {
    return await done;
  } finally {
    signal.removeEventListener('abort', onAbort);
    server.close();
    server.closeAllConnections?.();
  }
}
