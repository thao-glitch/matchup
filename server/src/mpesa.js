/**
 * M-PESA Daraja — STK push (Lipa na M-PESA Online).
 *
 * This is the "press Pay → your phone prompts you → type your PIN" half of
 * the platform. The flow, end to end:
 *
 *   1. `stkPush()`  → Daraja returns a `CheckoutRequestID` and the user's
 *      phone immediately shows the PIN prompt. We persist that id on the
 *      charge row BEFORE calling, so a callback that races the response can
 *      still find its row (the id is unique-indexed).
 *   2. The phone confirms → Safaricom POSTs to `POST /api/mpesa/callback`
 *      with `ResultCode 0` and the `MpesaReceiptNumber` → we settle.
 *   3. Callbacks get lost (firewalls, restarts), so the client also polls the
 *      charge and, while it is pending, `queryStatus()` asks Daraja directly —
 *      three independent ways to reach `paid`.
 *
 * Credentials come from the `mpesa` settings document (edited in
 * `/admin` → Settings), not from the environment: the owner can rotate a key
 * without a redeploy, and nothing here is ever exposed to a client.
 *
 * There is no dependency on `@safaricom/*` SDKs — Daraja is three plain JSON
 * POSTs, and Node 20 ships `fetch`.
 */
const settings = require('./settings');

const TZ_OFFSET_MS = 3 * 60 * 60 * 1000; // Daraja timestamps are East Africa Time

class MpesaError extends Error {
  constructor(message, code = 'mpesa', { ambiguous = false } = {}) {
    super(message);
    this.name = 'MpesaError';
    this.code = code;
    /**
     * True when the request may have reached Safaricom but we never saw a
     * reply (network drop, 5xx, gateway timeout). Callers must NOT refund a
     * reservation on an ambiguous error: the payout may still complete.
     */
    this.ambiguous = ambiguous;
  }
}

/** The stored Daraja config (never the masked admin view). */
function config() {
  return settings.get().mpesa;
}

function isConfigured() {
  const cfg = config();
  return Boolean(
    cfg.enabled && cfg.consumerKey && cfg.consumerSecret && cfg.shortcode && cfg.passkey,
  );
}

function baseUrl() {
  return String(config().baseUrl || 'https://sandbox.safaricom.co.ke').replace(/\/+$/, '');
}

/** `0712 345 678`, `+254712345678`, `254712345678` → `254712345678`. */
function normalizePhone(value) {
  const digits = String(value || '').replace(/[^0-9]/g, '');
  if (digits.startsWith('254')) return digits;
  if (digits.startsWith('0')) return `254${digits.slice(1)}`;
  if (digits.startsWith('7') || digits.startsWith('1')) return `254${digits}`;
  return digits;
}

function isValidPhone(value) {
  return /^254(7|1)\d{8}$/.test(normalizePhone(value));
}

/** `YYYYMMDDHHmmss` in EAT — must match the one used to build the password. */
function timestamp() {
  const now = new Date(Date.now() + TZ_OFFSET_MS);
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}` +
    `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`
  );
}

// ── OAuth token ──────────────────────────────────────────────────────────────

/** @type {{ token: string, expiresAt: number } | null} */
let tokenCache = null;

async function getAuthToken({ force = false } = {}) {
  if (!force && tokenCache && tokenCache.expiresAt > Date.now() + 30_000) {
    return tokenCache.token;
  }
  const cfg = config();
  const auth = Buffer.from(`${cfg.consumerKey}:${cfg.consumerSecret}`).toString('base64');
  const res = await fetch(`${baseUrl()}/oauth/v1/generate?grant_type=client_credentials`, {
    method: 'GET',
    headers: { authorization: `Basic ${auth}`, accept: 'application/json' },
  }).catch((err) => {
    throw new MpesaError(`Could not reach M-PESA (${err.message}).`, 'network');
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    throw new MpesaError(
      'M-PESA rejected the credentials — check the consumer key and secret in Settings.',
      'auth',
    );
  }
  // Daraja reports `expires_in` in seconds (3590 is the usual value).
  tokenCache = {
    token: body.access_token,
    expiresAt: Date.now() + Number(body.expires_in || 3590) * 1000,
  };
  return tokenCache.token;
}

/** Called after a settings save so a rotated key takes effect immediately. */
function invalidateToken() {
  tokenCache = null;
}

// ── STK push ─────────────────────────────────────────────────────────────────

/**
 * Which rail a prompt bills against.
 *
 * The shortcode alone cannot say: a Paybill and a Buy Goods till are both
 * 5–7 digits, and Safaricom rejects a request that names the wrong one. So
 * the owner picks the rail in Settings and every push follows that choice.
 *
 * @param {{ shortcodeType?: string }} cfg
 * @returns {'CustomerPayBillOnline' | 'CustomerBuyGoodsOnline'}
 */
const transactionType = (cfg) =>
  cfg && cfg.shortcodeType === 'till' ? 'CustomerBuyGoodsOnline' : 'CustomerPayBillOnline';

/**
 * Prompt a phone for payment. Returns the ids the callback will echo back.
 *
 * @param {{ phone: string, amount: number, accountRef: string, description: string }} opts
 * @returns {Promise<{ checkoutRequestId: string, merchantRequestId: string }>}
 */
async function stkPush({ phone, amount, accountRef, description }) {
  const cfg = config();
  const msisdn = normalizePhone(phone);
  if (!isValidPhone(msisdn)) {
    throw new MpesaError('Enter a valid Safaricom number, e.g. 0712 345 678.', 'invalid-phone');
  }
  const shillings = Math.max(1, Math.round(Number(amount) || 0));
  const ts = timestamp();
  const password = Buffer.from(`${cfg.shortcode}${cfg.passkey}${ts}`).toString('base64');

  const payload = {
    BusinessShortCode: cfg.shortcode,
    Password: password,
    Timestamp: ts,
    TransactionType: transactionType(cfg),
    // Daraja takes whole shillings only — round here so the charge row, the
    // wallet split and the prompt all agree on the same number.
    Amount: shillings,
    PartyA: msisdn,
    // Buy Goods: `BusinessShortCode` is the store / head-office number used at
    // Go Live (it also builds the password), while `PartyB` is the till that
    // actually receives the money. They are the same number on many individual
    // tills — hence the fallback — but when Safaricom gave you two numbers,
    // sending the store number as PartyB is refused.
    PartyB: cfg.shortcodeType === 'till' ? cfg.tillNumber || cfg.shortcode : cfg.shortcode,
    PhoneNumber: msisdn,
    CallBackURL: cfg.callbackUrl,
    AccountReference: String(accountRef || 'Matchup').slice(0, 12),
    TransactionDesc: String(description || 'Matchup').slice(0, 13),
  };

  const token = await getAuthToken();
  const res = await fetch(`${baseUrl()}/mpesa/stkpush/v1/processrequest`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify(payload),
  }).catch((err) => {
    throw new MpesaError(`Could not reach M-PESA (${err.message}).`, 'network');
  });

  let body = await res.json().catch(() => ({}));
  // An expired token is the one auth failure worth retrying once.
  if (res.status === 401) {
    await getAuthToken({ force: true });
    const retry = await fetch(`${baseUrl()}/mpesa/stkpush/v1/processrequest`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await getAuthToken()}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(payload),
    }).catch(() => null);
    if (retry) body = await retry.json().catch(() => ({}));
  }

  if (String(body.ResponseCode) !== '0' || !body.CheckoutRequestID) {
    const message =
      body.errorMessage ||
      body.ResponseDescription ||
      body.ResponseCode && `M-PESA refused the request (${body.ResponseCode}).` ||
      'M-PESA did not accept the request — try again in a moment.';
    throw new MpesaError(String(message), 'rejected');
  }

  return {
    checkoutRequestId: String(body.CheckoutRequestID),
    merchantRequestId: String(body.MerchantRequestID || ''),
  };
}

/**
 * Ask Daraja where a push got to — the fallback when the callback never
 * arrives (the client polls this through the charge status endpoint).
 *
 * @returns {Promise<{ complete: boolean, resultCode: number|null, receipt: string|null, description: string|null }>}
 */
async function queryStatus(checkoutRequestId) {
  const cfg = config();
  const ts = timestamp();
  const password = Buffer.from(`${cfg.shortcode}${cfg.passkey}${ts}`).toString('base64');
  const token = await getAuthToken();

  const res = await fetch(`${baseUrl()}/mpesa/stkpushquery/v1/query`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({
      BusinessShortCode: cfg.shortcode,
      Password: password,
      Timestamp: ts,
      CheckoutRequestID: checkoutRequestId,
    }),
  }).catch(() => null);
  if (!res) return { complete: false, resultCode: null, receipt: null, description: null };

  const body = await res.json().catch(() => ({}));
  const code = body.ResultCode === undefined ? null : Number(body.ResultCode);
  if (code === null) return { complete: false, resultCode: null, receipt: null, description: null };
  return {
    complete: true,
    resultCode: code,
    // ResultCode 0 carries the receipt in ResultDesc on some sandboxes; the
    // callback is the authoritative source, so this only unblocks pending rows.
    receipt: code === 0 ? String(body.ResultDesc || '').match(/\b[A-Z0-9]{10}\b/)?.[0] || null : null,
    description: body.ResultDesc ? String(body.ResultDesc) : null,
  };
}

/**
 * Instant creator payouts (B2C).
 *
 * STK push is a collection rail; it cannot send money back to a phone. The
 * same Daraja credentials can call B2C once Safaricom has approved B2C on the
 * organisation shortcode and the owner has created an API operator with the
 * ORG B2C API Initiator role. This module deliberately keeps the payout
 * credential separate from the STK passkey: the B2C `SecurityCredential` is
 * the initiator password encrypted with Safaricom's public certificate, not
 * the Lipa na M-PESA passkey.
 */
function payoutsConfigured() {
  const cfg = config();
  return Boolean(
    cfg.enabled &&
      cfg.payoutsEnabled &&
      cfg.consumerKey &&
      cfg.consumerSecret &&
      (cfg.payoutShortcode || cfg.shortcode) &&
      cfg.initiatorName &&
      cfg.securityCredential,
  );
}

/** The origin of the configured callback, used for the default B2C URLs. */
function callbackOrigin() {
  const raw = String(config().callbackUrl || '').trim();
  if (!raw) return '';
  try {
    return new URL(raw).origin;
  } catch {
    return '';
  }
}

/** Default result/timeout URLs; public and free of the words Daraja refuses. */
function payoutUrls() {
  const cfg = config();
  const origin = callbackOrigin();
  const result = String(cfg.payoutResultUrl || '').trim() || (origin ? `${origin}/api/payouts/notify` : '');
  const timeout = String(cfg.payoutTimeoutUrl || '').trim() || (origin ? `${origin}/api/payouts/timeout` : '');
  return { result, timeout };
}

/**
 * Ask Daraja to send money to a phone. Returns once Safaricom has *accepted*
 * the request; the final success/failure arrives on the result URL.
 *
 * `originatorId` is generated and persisted by the caller before this call so
 * a callback that races the HTTP response can still find its ledger row.
 *
 * @param {{ phone: string, amount: number, originatorId: string, remarks?: string }} opts
 * @returns {Promise<{ originatorId: string, conversationId: string, description: string }>}
 */
async function b2cPayment({ phone, amount, originatorId, remarks }) {
  const cfg = config();
  if (!payoutsConfigured()) {
    throw new MpesaError(
      'Instant payouts are not configured yet — add the B2C shortcode, initiator and security credential in Settings.',
      'payout-not-configured',
    );
  }
  const msisdn = normalizePhone(phone);
  if (!isValidPhone(msisdn)) {
    throw new MpesaError('Enter a valid Safaricom number, e.g. 0712 345 678.', 'invalid-phone');
  }
  const urls = payoutUrls();
  if (!/^https:\/\//i.test(urls.result) || !/^https:\/\//i.test(urls.timeout)) {
    throw new MpesaError(
      'B2C needs public https result and timeout URLs — save the STK callback URL first, or fill the payout URLs in Settings.',
      'payout-url',
    );
  }

  const shillings = Math.max(1, Math.round(Number(amount) || 0));
  const payload = {
    OriginatorConversationID: String(originatorId).slice(0, 80),
    InitiatorName: cfg.initiatorName,
    SecurityCredential: cfg.securityCredential,
    CommandID: 'BusinessPayment',
    Amount: shillings,
    PartyA: String(cfg.payoutShortcode || cfg.shortcode),
    PartyB: msisdn,
    Remarks: String(remarks || cfg.payoutRemarks || 'Matchup payout').slice(0, 100),
    QueueTimeOutURL: urls.timeout,
    ResultURL: urls.result,
    Occasion: 'Payout',
  };

  const post = async (token, path = '/mpesa/b2c/v3/paymentrequest') => {
    try {
      return await fetch(`${baseUrl()}${path}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      // The request may have reached Safaricom even though the reply never
      // arrived — treat this as ambiguous, never as a safe-to-refund failure.
      throw new MpesaError(
        `Could not confirm the M-PESA reply (${err.message}).`,
        'network',
        { ambiguous: true },
      );
    }
  };

  let path = '/mpesa/b2c/v3/paymentrequest';
  let res = await post(await getAuthToken(), path);
  // Daraja v3 is current; some older production apps still expose v1 only.
  if (res.status === 404) {
    path = '/mpesa/b2c/v1/paymentrequest';
    res = await post(await getAuthToken(), path);
  }
  if (res.status === 401) {
    await getAuthToken({ force: true });
    res = await post(await getAuthToken(), path);
  }
  if (res.status === 408 || res.status >= 500) {
    throw new MpesaError(
      `M-PESA did not reply (HTTP ${res.status}) — the payout may still complete.`,
      'network',
      { ambiguous: true },
    );
  }

  const body = await res.json().catch(() => ({}));
  if (String(body.ResponseCode) !== '0' || !body.ConversationID) {
    const message =
      body.errorMessage ||
      body.ResponseDescription ||
      body.ResultDesc ||
      (body.ResponseCode ? `M-PESA refused the payout (${body.ResponseCode}).` : 'M-PESA did not accept the payout.');
    throw new MpesaError(String(message), 'payout-rejected');
  }

  return {
    originatorId: String(body.OriginatorConversationID || originatorId),
    conversationId: String(body.ConversationID),
    description: String(body.ResponseDescription || 'Payout accepted by M-PESA.'),
  };
}

/**
 * Normalize a B2C result (or timeout) callback.
 *
 * Shape:
 *   { Result: { ResultCode, ResultDesc, OriginatorConversationID,
 *               ConversationID, ResultParameters: { ResultParameter: [...] } } }
 *
 * The receipt is only present on success; failures still carry the id, which
 * is what lets us refund the right reservation.
 */
function parsePayoutResult(raw) {
  const result = raw?.Result || raw?.result || raw?.Body?.Result;
  if (!result || !result.OriginatorConversationID) return null;
  const parameters = result.ResultParameters?.ResultParameter || [];
  const find = (key) => parameters.find((item) => item.Key === key)?.Value ?? null;
  return {
    originatorId: String(result.OriginatorConversationID),
    conversationId: String(result.ConversationID || ''),
    resultCode: Number(result.ResultCode ?? 1),
    description: String(result.ResultDesc || ''),
    receipt: find('TransactionReceipt') == null ? null : String(find('TransactionReceipt')),
    amount: find('TransactionAmount') == null ? null : Number(find('TransactionAmount')),
  };
}

/**
 * Diagnose the Daraja setup, one requirement at a time.
 *
 * "M-PESA is not working" is four different problems with four different
 * fixes, and this reports each one separately so the owner never has to
 * guess which. `ok` is tri-state: `true` passed, `false` is broken, `null`
 * is "cannot judge until the earlier requirements are met".
 *
 * Pass a `phone` for the only honest end-to-end proof: a real KES 1 prompt.
 * Safaricom validates the shortcode, the passkey and the token when it builds
 * that prompt, so nothing upstream of it can lie to you.
 *
 * @param {{phone?: string}} opts
 * @returns {Promise<{ ok: boolean, checks: Array<{name:string, ok:boolean|null, message:string}> }>}
 */
async function testConnection({ phone } = {}) {
  const cfg = config();
  const checks = [];
  const add = (name, ok, message) => checks.push({ name, ok, message });

  add(
    'enabled',
    Boolean(cfg.enabled),
    cfg.enabled
      ? 'M-PESA is switched on in Settings.'
      : 'M-PESA is switched off — turn it on in Settings.',
  );
  add(
    'credentials',
    Boolean(cfg.consumerKey && cfg.consumerSecret),
    cfg.consumerKey && cfg.consumerSecret
      ? 'Consumer key and secret are set.'
      : 'The consumer key and secret from the Daraja app are missing.',
  );
  add(
    'shortcode',
    Boolean(cfg.shortcode),
    cfg.shortcode
      ? `Shortcode ${cfg.shortcode} is set (${cfg.shortcodeType === 'till' ? 'Buy Goods till' : 'Paybill'})` +
        (cfg.shortcodeType === 'till'
          ? cfg.tillNumber
            ? ` — money collects on till ${cfg.tillNumber}.`
            : ' — PartyB falls back to the shortcode; add the till number if Safaricom gave you a different one.'
          : '.')
      : 'No shortcode. STK push bills against a Paybill or Till number — Safaricom ' +
        'rejects the request without one. Register a Paybill and tell Safaricom to ' +
        'settle it to your M-PESA number: that is what makes your number the one ' +
        'that receives the cash.',
  );
  add(
    'passkey',
    Boolean(cfg.passkey),
    cfg.passkey
      ? 'The Lipa na M-PESA passkey is set.'
      : 'The Lipa na M-PESA Online passkey is missing — it is the long string ' +
        'Safaricom issues with the shortcode, not your account password.',
  );
  add(
    'callback',
    /^https:\/\//i.test(String(cfg.callbackUrl || '')),
    /^https:\/\//i.test(String(cfg.callbackUrl || ''))
      ? `Safaricom will report results to ${cfg.callbackUrl}.`
      : 'The callback URL must be a public https address — Safaricom refuses plain ' +
        'http, and without a reachable callback verification is left to polling.',
  );

  // The only check that actually talks to Safaricom.
  let reachable = false;
  if (cfg.consumerKey && cfg.consumerSecret) {
    try {
      await getAuthToken({ force: true });
      reachable = true;
      add('token', true, 'Safaricom accepted the credentials and issued a token.');
    } catch (err) {
      add('token', false, err.message);
    }
  } else {
    add('token', null, 'Not tested — add the consumer key and secret first.');
  }

  if (phone) {
    const ready = cfg.shortcode && cfg.passkey && reachable;
    if (!ready) {
      add(
        'stk',
        null,
        'Not tested — a working token, a shortcode and a passkey are needed first.',
      );
    } else {
      try {
        const ids = await stkPush({
          phone,
          amount: 1,
          accountRef: 'TEST',
          description: 'Test',
        });
        add(
          'stk',
          true,
          `Prompt sent — check the phone. Enter the PIN to complete a real KES 1 ` +
            `payment (${ids.checkoutRequestId}).`,
        );
      } catch (err) {
        add('stk', false, err.message);
      }
    }
  } else {
    add('stk', null, 'Not tested — send a phone number to fire a real KES 1 prompt.');
  }

  return { ok: checks.every((check) => check.ok !== false), checks };
}

/**
 * Normalize the callback Daraja POSTs to `/api/mpesa/callback`.
 * Accepts both the current shape and the older wrapped one, so a sandbox
 * account on either version still settles.
 *
 * @returns {{ checkoutRequestId: string, merchantRequestId: string, resultCode: number,
 *             description: string, amount: number|null, receipt: string|null } | null}
 */
function parseCallback(raw) {
  const stk =
    raw?.Body?.stkCallback ||
    raw?.stkCallback ||
    raw?.CallbackMetadata ||
    null;
  if (!stk || !stk.CheckoutRequestID) return null;

  const items = stk.CallbackMetadata?.Item || [];
  const find = (name) => items.find((item) => item.Name === name)?.Value ?? null;

  return {
    checkoutRequestId: String(stk.CheckoutRequestID),
    merchantRequestId: String(stk.MerchantRequestID || ''),
    resultCode: Number(stk.ResultCode) || 0,
    description: String(stk.ResultDesc || ''),
    amount: find('Amount') == null ? null : Number(find('Amount')),
    receipt: find('MpesaReceiptNumber') == null ? null : String(find('MpesaReceiptNumber')),
  };
}

/** Daraja expects an immediate ack or it keeps retrying the POST. */
const ACK = { ResultCode: 0, ResultDesc: 'Accepted' };
const NACK = { ResultCode: 1, ResultDesc: 'Rejected' };

module.exports = {
  MpesaError,
  config,
  isConfigured,
  normalizePhone,
  isValidPhone,
  getAuthToken,
  invalidateToken,
  stkPush,
  transactionType,
  queryStatus,
  payoutsConfigured,
  payoutUrls,
  b2cPayment,
  parsePayoutResult,
  testConnection,
  parseCallback,
  ACK,
  NACK,
};
