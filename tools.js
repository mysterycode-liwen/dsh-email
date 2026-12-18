import { readFile, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, resolve } from 'node:path';

/**
 * File attachments for the model-facing mail_send / mail_draft tools.
 *
 * The model passes absolute file paths; the plugin reads the bytes itself, so
 * the model never has to produce base64. Because this lets a tool call copy a
 * local file into an email, it is deliberately conservative: absolute paths
 * only, regular files only, a count and size cap, and a refusal for locations
 * that normally hold credentials. The refusal list is a best-effort safety net
 * against accidents and prompt injection, NOT a sandbox: the real control is
 * that the tool is off by default and the user confirms what gets mailed.
 */
const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024; // same cap the compose UI path enforces
const SECRET_DIRS = new Set(['.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.dsh', '.config', '.password-store']);
const SECRET_FILE = /^(\.env(\..*)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|.*\.(pem|key|pfx|p12|kdbx|keystore)|credentials(\.json)?|secrets?(\.json|\.ya?ml)?)$/i;

function looksSecret(path) {
  const parts = path.replace(/\\/g, '/').split('/').filter(Boolean);
  const file = parts.pop() || '';
  return SECRET_FILE.test(file) || parts.some(p => SECRET_DIRS.has(p.toLowerCase()));
}

/** Read the files named by `paths` into [{name, content(base64)}] for the plugin's request handler. */
async function loadAttachments(paths) {
  if (paths === undefined || paths === null) return { attachments: [] };
  if (!Array.isArray(paths)) return { error: 'attachments must be an array of absolute file paths.' };
  if (paths.length > MAX_ATTACHMENTS) return { error: `At most ${MAX_ATTACHMENTS} attachments per mail.` };
  const attachments = [];
  let total = 0;
  for (const item of paths) {
    const given = String(item || '').trim();
    if (!given) continue;
    if (!isAbsolute(given)) return { error: `Attachment path must be absolute: ${given}` };
    let real;
    try {
      real = await realpath(resolve(given));
      const info = await stat(real);
      if (!info.isFile()) return { error: `Not a regular file: ${given}` };
      if (info.size > MAX_ATTACHMENT_BYTES) return { error: `Attachment is larger than 25 MB: ${given}` };
      total += info.size;
      if (total > MAX_ATTACHMENT_BYTES) return { error: 'Attachments together are larger than 25 MB; send them in separate mails.' };
    } catch {
      return { error: `Cannot read attachment (missing or no permission): ${given}` };
    }
    // Check the path as given AND where it really points (a symlink must not hide a secret).
    if (looksSecret(given) || looksSecret(real)) {
      return { error: `Refusing to attach a file in a credentials location: ${basename(real)}` };
    }
    try {
      attachments.push({ name: basename(real), content: (await readFile(real)).toString('base64') });
    } catch {
      return { error: `Cannot read attachment: ${given}` };
    }
  }
  return { attachments };
}

const ATTACHMENTS_PARAM = {
  type: 'array',
  items: { type: 'string' },
  description: `Optional files to attach, as ABSOLUTE local file paths (at most ${MAX_ATTACHMENTS}, 25 MB in total). The file name is taken from the path. Files in credential locations (.ssh, .env, keys, ...) are refused.`,
};

/**
 * Model-facing mailbox query tool.
 *
 * This tool is intentionally READ-ONLY: it never sends, deletes, or changes
 * mail, and it never exposes credentials (auth codes, passwords). Every call
 * is gated by the `agentMailAccess` setting — when off, the tool returns an
 * explicit "disabled" status and performs no mailbox access at all.
 *
 * All mailbox work is delegated to the plugin's existing request handler via a
 * synthetic Request, so the agent and the sidebar UI share one code path.
 *
 * NOTE: The definition below uses raw JSON Schema directly (the subset that
 * `ctx.tools.register` accepts). We deliberately avoid importing `defineTool`
 * from `@deepseek-ai/dsh-tools` because that package pulls in a deep dependency
 * chain (cordis, dsh-llm, dsh-scope, dsh-util-values, ...) that is not resolvable
 * from a local-link plugin. `defineTool` is only a DSL-to-JSON-Schema converter;
 * a plain ToolDefinition is registered identically.
 */
export function mailQueryTool(ctx, handleRequest, isEnabled) {
  // Gate is asynchronous: the authoritative switch lives in the credential
  // store (same source as the Settings UI), so we read it on every call through
  // the provided predicate. No access is granted unless it returns true.
  const gate = async () => (typeof isEnabled === 'function' && (await isEnabled()) === true);

  function disabledValue() {
    return {
      status: 'disabled',
      message: '邮箱查询未开启。请到插件设置中打开“允许 AI 助手查询邮箱内容”开关后再试。/ Mailbox query is disabled. Enable "Allow the AI assistant to query mailbox content" in the plugin settings first.',
    };
  }

  async function call(op, extra) {
    const url = 'http://dsh-mail.local/api/dsh-mail?op=' + encodeURIComponent(op);
    const request = new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op, ...extra }),
    });
    const response = await handleRequest(ctx, request);
    return response.json();
  }

  function render(_args, value) {
    if (!value || typeof value !== 'object') {
      return [{ type: 'text', text: String(value) }];
    }
    if (value.status === 'disabled' || value.status === 'error') {
      return [{ type: 'text', text: value.message || String(value.status) }];
    }
    return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
  }

  return {
    name: 'mail_query',
    description: 'Query the configured mailboxes (read-only). Requires the plugin setting "Allow the AI assistant to query mailbox content" to be enabled; otherwise returns a disabled status. Actions: list_accounts (list configured accounts; no secrets), list_messages (list recent messages in a folder), search_messages (find messages in a folder by text, sender, subject, date range or unread), get_message (read one message by uid), sent_messages (recent sent mail). Never sends, deletes, or modifies mail and never returns passwords or authorization codes.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          description: 'Query to run: list_accounts | list_messages | search_messages | get_message | sent_messages.',
          enum: ['list_accounts', 'list_messages', 'search_messages', 'get_message', 'sent_messages'],
        },
        accountId: {
          type: 'string',
          description: 'Account id from list_accounts. Required for list_messages, get_message, and sent_messages.',
        },
        folder: {
          type: 'string',
          description: 'IMAP folder to read. Defaults to INBOX. Only used by list_messages and get_message.',
        },
        limit: {
          type: 'integer',
          description: 'Maximum number of messages to return (1-100). Defaults to 20. Only used by list_messages and sent_messages.',
        },
        query: { type: 'string', description: 'search_messages: text to find in subject, sender, recipient or body.' },
        from: { type: 'string', description: 'search_messages: sender contains this.' },
        to: { type: 'string', description: 'search_messages: recipient contains this.' },
        subject: { type: 'string', description: 'search_messages: subject contains this.' },
        since: { type: 'string', description: 'search_messages: on or after this date, YYYY-MM-DD.' },
        before: { type: 'string', description: 'search_messages: before this date, YYYY-MM-DD.' },
        unseen: { type: 'boolean', description: 'search_messages: only unread messages.' },
        uid: {
          type: 'string',
          description: 'Message uid to read, from list_messages. Required for get_message.',
        },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          status: { type: 'string', description: 'disabled | error | ok' },
          message: { type: 'string', description: 'Human-readable message when status is disabled or error.' },
          data: { description: 'Query payload when status is ok.' },
        },
      },
      render,
    },
    async execute(args, exec) {
      if (!(await gate())) return disabledValue();

      try {
        const a = args || {};
        let data;
        switch (a.action) {
          case 'list_accounts': {
            data = await call('listAccounts', {});
            break;
          }
          case 'list_messages': {
            if (!a.accountId) {
              return { status: 'error', message: 'accountId is required for list_messages.' };
            }
            const limit = Math.max(1, Math.min(100, Number(a.limit) || 20));
            data = await call('listMessages', {
              id: a.accountId,
              folder: a.folder || 'INBOX',
              limit,
            });
            break;
          }
          case 'search_messages': {
            if (!a.accountId) {
              return { status: 'error', message: 'accountId is required for search_messages.' };
            }
            const limit = Math.max(1, Math.min(100, Number(a.limit) || 20));
            data = await call('searchMessages', {
              id: a.accountId, folder: a.folder || 'INBOX', limit,
              query: a.query, from: a.from, to: a.to, subject: a.subject,
              since: a.since, before: a.before, unseen: a.unseen === true,
            });
            break;
          }
          case 'get_message': {
            if (!a.accountId) {
              return { status: 'error', message: 'accountId is required for get_message.' };
            }
            if (!a.uid) {
              return { status: 'error', message: 'uid is required for get_message.' };
            }
            data = await call('getMessage', {
              id: a.accountId,
              uid: a.uid,
              folder: a.folder || 'INBOX',
            });
            break;
          }
          case 'sent_messages': {
            if (!a.accountId) {
              return { status: 'error', message: 'accountId is required for sent_messages.' };
            }
            data = await call('sentMessages', { id: a.accountId });
            break;
          }
          default:
            return { status: 'error', message: 'Unknown action: ' + a.action };
        }

        if (!data || data.ok === false) {
          const message = data && data.error ? String(data.error) : 'Mailbox query failed.';
          return { status: 'error', message };
        }
        // Strip server envelope; keep only the payload the UI would receive.
        const { ok, ...payload } = data;
        return { status: 'ok', data: payload };
      } catch (error) {
        if (exec && exec.signal && exec.signal.aborted) throw error;
        return {
          status: 'error',
          message: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}

/**
 * Model-facing mail SEND tool.
 *
 * Deliberately separate from the read-only mail_query tool and gated by its
 * own `agentMailSend` setting (off by default): sending is a real, outward
 * side effect and must never be implied by the query permission. As with
 * mail_query, the authoritative switch lives in the credential store and is
 * checked on every call, so turning it off revokes access immediately.
 */
export function mailSendTool(ctx, handleRequest, isEnabled) {
  const gate = async () => (typeof isEnabled === 'function' && (await isEnabled()) === true);

  function disabledValue() {
    return {
      status: 'disabled',
      message: '邮件发送未开启。请到插件设置中打开"允许 AI 助手发送邮件"开关后再试。/ Mail sending is disabled. Enable "Allow the AI assistant to send mail" in the plugin settings first.',
    };
  }

  async function call(op, extra) {
    const url = 'http://dsh-mail.local/api/dsh-mail?op=' + encodeURIComponent(op);
    const request = new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op, ...extra }),
    });
    const response = await handleRequest(ctx, request);
    return response.json();
  }

  function render(_args, value) {
    if (!value || typeof value !== 'object') {
      return [{ type: 'text', text: String(value) }];
    }
    if (value.status === 'disabled') {
      return [{ type: 'text', text: value.message || String(value.status) }];
    }
    return [{ type: 'text', text: String(value.message || JSON.stringify(value, null, 2)) }];
  }

  return {
    name: 'mail_send',
    description: 'Send an email (optionally with file attachments, given as absolute paths) through one of the configured mail accounts. Requires the plugin setting "Allow the AI assistant to send mail" to be enabled; otherwise returns a disabled status. This ACTUALLY delivers mail to the recipients — confirm recipients and content with the user before calling. Never exposes passwords or authorization codes.',
    parameters: {
      type: 'object',
      properties: {
        accountId: {
          type: 'string',
          description: 'Account id to send from. Get it from mail_query with action=list_accounts.',
        },
        to: {
          type: 'string',
          description: 'Recipient email address(es), separated by commas or semicolons.',
        },
        subject: {
          type: 'string',
          description: 'Email subject.',
        },
        body: {
          type: 'string',
          description: 'Plain-text email body.',
        },
        attachments: ATTACHMENTS_PARAM,
      },
      required: ['accountId', 'to', 'body'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          status: { type: 'string', description: 'disabled | error | ok' },
          message: { type: 'string', description: 'Human-readable result message.' },
        },
      },
      render,
    },
    async execute(args, exec) {
      if (!(await gate())) return disabledValue();

      try {
        const a = args || {};
        if (!a.accountId) return { status: 'error', message: 'accountId is required.' };
        const to = String(a.to || '').trim();
        if (!to) return { status: 'error', message: 'to is required.' };
        const body = typeof a.body === 'string' ? a.body : '';
        if (!body.trim()) return { status: 'error', message: 'body is required.' };

        const loaded = await loadAttachments(a.attachments);
        if (loaded.error) return { status: 'error', message: loaded.error };

        const result = await call('sendMessage', {
          id: a.accountId,
          to,
          subject: String(a.subject || ''),
          body,
          attachments: loaded.attachments,
        });
        if (!result || result.ok === false) {
          const message = result && result.error ? String(result.error) : 'Failed to send mail.';
          return { status: 'error', message };
        }
        const names = loaded.attachments.map(x => x.name);
        return {
          status: 'ok',
          message: '邮件已发送成功。/ Mail sent successfully.' + (names.length ? ` 附件 / Attachments (${names.length}): ${names.join(', ')}` : ''),
        };
      } catch (error) {
        if (exec && exec.signal && exec.signal.aborted) throw error;
        return {
          status: 'error',
          message: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}

/**
 * Model-facing mail DRAFT tool.
 *
 * Saves a message into the account's Drafts folder (IMAP APPEND with \Draft)
 * so the user can review, edit and send it from their own mail app. It never
 * opens an SMTP connection and cannot deliver anything. It is separate from the
 * read-only mail_query tool because it writes to the mailbox, and it is gated
 * by the same `agentMailAccess` setting, checked on every call, so turning
 * that switch off revokes it immediately.
 */
export function mailDraftTool(ctx, handleRequest, isEnabled) {
  const gate = async () => (typeof isEnabled === 'function' && (await isEnabled()) === true);

  function disabledValue() {
    return {
      status: 'disabled',
      message: '邮箱访问未开启。请到插件设置中打开"允许 AI 助手查询邮箱内容"开关后再试。/ Mailbox access is disabled. Enable "Allow the AI assistant to query mailbox content" in the plugin settings first.',
    };
  }

  async function call(op, extra) {
    const url = 'http://dsh-mail.local/api/dsh-mail?op=' + encodeURIComponent(op);
    const request = new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op, ...extra }),
    });
    const response = await handleRequest(ctx, request);
    return response.json();
  }

  function render(_args, value) {
    if (!value || typeof value !== 'object') {
      return [{ type: 'text', text: String(value) }];
    }
    return [{ type: 'text', text: String(value.message || JSON.stringify(value, null, 2)) }];
  }

  return {
    name: 'mail_draft',
    description: 'Save an email (optionally with file attachments, given as absolute paths) as a DRAFT in one of the configured mail accounts (its Drafts folder). It never sends anything: the user reviews and sends the draft from their mail app. Requires the plugin setting "Allow the AI assistant to query mailbox content" to be enabled; otherwise returns a disabled status. Get accountId from mail_query with action=list_accounts. Never exposes passwords or authorization codes.',
    parameters: {
      type: 'object',
      properties: {
        accountId: {
          type: 'string',
          description: 'Account id to save the draft in. Get it from mail_query with action=list_accounts.',
        },
        to: {
          type: 'string',
          description: 'Recipient email address(es), separated by commas or semicolons. May be empty.',
        },
        subject: {
          type: 'string',
          description: 'Email subject.',
        },
        body: {
          type: 'string',
          description: 'Plain-text email body.',
        },
        inReplyTo: {
          type: 'string',
          description: 'Optional Message-ID of the mail this replies to, so mail clients thread the draft.',
        },
        attachments: ATTACHMENTS_PARAM,
      },
      required: ['accountId', 'subject', 'body'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          status: { type: 'string', description: 'disabled | error | ok' },
          message: { type: 'string', description: 'Human-readable result message.' },
          folder: { type: 'string', description: 'The folder the draft was saved in.' },
        },
      },
      render,
    },
    async execute(args, exec) {
      if (!(await gate())) return disabledValue();

      try {
        const a = args || {};
        if (!a.accountId) return { status: 'error', message: 'accountId is required.' };
        const subject = String(a.subject || '');
        const body = typeof a.body === 'string' ? a.body : '';
        if (!subject.trim() && !body.trim()) {
          return { status: 'error', message: 'A draft needs a subject or a body.' };
        }

        const loaded = await loadAttachments(a.attachments);
        if (loaded.error) return { status: 'error', message: loaded.error };

        const result = await call('saveDraft', {
          id: a.accountId,
          to: String(a.to || '').trim(),
          subject,
          body,
          inReplyTo: String(a.inReplyTo || ''),
          attachments: loaded.attachments,
        });
        if (!result || result.ok === false) {
          const message = result && result.error ? String(result.error) : 'Failed to save the draft.';
          return { status: 'error', message };
        }
        const names = loaded.attachments.map(x => x.name);
        return {
          status: 'ok',
          folder: result.folder,
          message: '已保存为草稿，未发送。/ Saved as a draft. Nothing was sent.' + (names.length ? ` 附件 / Attachments (${names.length}): ${names.join(', ')}` : ''),
        };
      } catch (error) {
        if (exec && exec.signal && exec.signal.aborted) throw error;
        return {
          status: 'error',
          message: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}
