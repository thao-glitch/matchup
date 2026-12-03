# Accepting payments: M-PESA STK push, straight to your number

Matchup takes money the Kenyan way, but it does not wait for a bank
statement. A visitor enters their M-PESA number, their phone prompts them for
the PIN, and the moment they confirm, Safaricom's callback settles the charge
and premium switches on. There is no card form, no redirect, no account
number to copy and nothing for you to approve by hand.

This guide covers both halves: what you need from Safaricom, and how the app
is wired to it.

---

## 1. The one thing to understand first

**STK push bills against a shortcode, not against a bare phone number.**
Daraja's `/mpesa/stkpush/v1/processrequest` requires a `BusinessShortCode`
in the request. Without one Safaricom rejects it outright — that is not a
Matchup limitation, it is how Lipa na M-PESA Online works.

Here is the part that matters for you: **you do not need a business bank
account for the money to reach your own phone.** The flow is:

```
buyer's phone  ──PIN──▶  your shortcode's collection account  ──settlement──▶  your M-PESA number
```

The shortcode is only the collection point. You tell Safaricom to get its
balance onto a number you choose, and that number is yours — the same personal
M-PESA line you use every day. That last hop is configured on Safaricom's side,
not in this codebase, and it is the step that makes "my number receives the
cash" true.

So what you need from Safaricom is:

| What | Why | Roughly |
| --- | --- | --- |
| A **Paybill** *or* **Buy Goods till** number | It is the `BusinessShortCode` every STK push bills against | Applying is free |
| Its **balance settled to your M-PESA number** | So the collected money lands on your line, not in a bank | Set on registration (paybill) / withdrawn from the shortcode (till) |
| A **Lipa na M-PESA Online passkey** | Signs the request — long string, issued with the shortcode, not your account password | Issued with the shortcode |
| **Consumer key + secret** | The Daraja app credentials that fetch the OAuth token | Free, from the Daraja portal |

**Paybill or till?** STK push supports both, but the request has to name the
rail: `CustomerPayBillOnline` bills a Paybill, `CustomerBuyGoodsOnline` bills a
Buy Goods till, and Safaricom rejects a mismatch. Tell the app which one you
hold under **Settings → M-PESA → Shortcode type** (it defaults to Paybill).

If you are applying from scratch, the **till is the easier one to get**: an
individual can apply without a registered company (national ID + KRA PIN; a
county business permit is often asked for too), it is free, and it is usually
issued within about a day. Apply at **hub.m-pesaforbusiness.co.ke** → *Apply for
a Paybill or Till*, or walk into a Safaricom Shop with the Lipa na M-PESA form.
Money collects on the till and you withdraw it to your own M-PESA number from
there. A **Paybill** needs fuller business KYC and settles its balance to your
number on Safaricom's side — either way the cash ends on your personal line.

> If you have no shortcode yet, everything still works against the Daraja
> **sandbox** (`174379` + the sandbox passkey) so you can finish wiring and
> testing the app. Real money needs the production shortcode.

---

## 2. Payouts — creators withdraw any time

There is one collection method on the platform: the STK push above. There is
no manual/Pochi fallback and nothing for you to approve before a buyer gets
what they paid for — the Daraja callback settles the charge by itself.

The creator's half works like this:

1. When a charge settles, the platform keeps its commission (set under
   **Settings → Social & commissions** in `commerce.commissionRate`, 15% by
   default) and the **net** is credited to the creator's wallet immediately. On
   a KES 100 sale at 15%, KES 85 reaches the creator.
2. The creator opens **`/wallet`** and requests a withdrawal **at any time** —
   there is no weekly window and no payout day. The amount is reserved the
   instant the request is made (`balance >= amount`), so the same shilling can
   never be requested twice.
3. **With Daraja B2C configured**, the reservation is sent straight to the
   creator's phone. The wallet entry stays `pending` until Safaricom's result
   callback records the receipt, then flips to **Paid** automatically. A
   definite rejection refunds the reservation immediately; an ambiguous
   network/5xx error keeps it pending, because the payout may still complete.
4. **Without B2C**, the request appears in **`/admin` → Earnings → Payout
   requests** with the creator's M-PESA number and amount. Send the money from
   the platform's till/balance to that number, then **approve** the request to
   mark it paid. **Reject** puts the reservation back into their wallet.
5. Everything is audited in `/admin` → Audit, and the creator sees each entry
   (sale, adjustment, payout) on the wallet statement.

The admin panel distinguishes the two cases. **Approve** on a normal request
sends B2C when configured, otherwise it records a manual transfer. A row that
already says **Sent to M-PESA** was submitted earlier; approving it only
reconciles the statement and never sends a second transfer. Rejecting such a
row asks for a second confirmation after checking the M-PESA statement,
because refunding a payout that later completes would pay the creator twice.

Creators can withdraw any amount from KES 1. M-PESA charges per send, so
waiting for a larger balance is usually cheaper for both sides. The platform's
share never enters a creator's wallet: the split happens once, at settlement.

**Your cash position** is on the same Earnings screen: *Collected in M-PESA*
(paid charges minus approved payouts), *Owed to creators* (wallet balances plus
pending payout reservations), and *Your earnings* (the difference). It is an
estimate from the app's own rows and is labelled **before M-PESA fees** —
Safaricom's transaction charges, taxes and any money moved outside the app are
not in the ledger.

### Turning on instant payouts (B2C)

B2C is a **separate Daraja product** from STK push. STK only collects money;
B2C sends it back to a phone. Ask Safaricom to enable **B2C** on the
organisation shortcode, then create an API operator with the **ORG B2C API
Initiator** role. In **`/admin` → Settings → M-PESA → Instant creator
payouts**, fill:

| Field | What it is |
| --- | --- |
| **Send payouts automatically** | The owner switch. Off queues every withdrawal for a manual transfer even when the credentials are present |
| **B2C shortcode** | The organisation shortcode B2C was approved on. Leave empty to reuse the STK shortcode |
| **Initiator name** | The API operator username with the ORG B2C API Initiator role |
| **Security credential** | The initiator password encrypted with Safaricom's **production** public certificate and base64-encoded. This is *not* the STK passkey. Masked on read like the other secrets |
| **Payout remarks** | What appears on the creator's M-PESA statement |
| **Payout result URL** | Leave empty to use `https://<host>/api/payouts/notify` |
| **Payout timeout URL** | Leave empty to use `https://<host>/api/payouts/timeout`. Queue timeouts are logged without refunding, because a late result may still pay out |

The app derives both payout URLs from the STK callback origin when the fields
are empty, so a production deployment with a working callback URL needs no
extra URLs. The endpoints are public and idempotent: duplicate callbacks, a
timeout followed by a result, and an admin click racing the callback all settle
the same reservation exactly once.

> Until Safaricom enables B2C and these fields are saved, `payoutsReady` is
> false and every withdrawal queues for the manual fallback. That is expected,
> not an error.

## 3. How the app is wired

One table, `charges`, holds every payment on the platform — premium, post
purchases, room entry and paid 1:1 bookings alike:

1. **The row is written first**, then the STK push is fired. The
   `CheckoutRequestID` is written onto the row immediately after, and it is
   unique-indexed, so a callback arriving in the same millisecond still finds
   its row.
2. **Their phone prompts for the PIN.** They confirm, and Safaricom POSTs to
   `POST /api/payments/notify` (the legacy `/api/mpesa/callback` still works
   for an already-configured deployment, but Safaricom refuses to *accept* a
   new callback URL containing `mpesa`).
3. **`settle()` flips `pending → paid`.** That UPDATE carries a
   `WHERE status = 'pending'`, so the callback and the status poll can race it
   and exactly one wins — nobody is ever charged twice, and no creator wallet is
   ever credited twice.
4. **Polling is the safety net.** Callbacks get lost (firewalls, restarts,
   tunnel changes), so while the charge is pending the client polls it and
   the server asks Daraja's query endpoint directly after giving the callback
   a six-second head start. Three independent ways to reach `paid`.

For a premium charge, settling stamps `premium_until` on the **buyer** — they
bought time, not credit, so no creator wallet is touched. A `booking` charge
settles a paid 1:1 order: the seller's net is credited, the booking is marked
paid, and a private two-person room is created for the pair.

The period is stamped onto the charge row when it is opened, so editing the
price or the premium length in Settings later cannot change what someone was
already prompted for.

---

## 4. Configuring the app

Everything below is edited in **`/admin` → Settings** and takes effect
immediately for every visitor. No redeploy, no code change.

**Premium subscription** — the price, the number of days granted, the product
name on the button, and the wording shown under it.

**Google sign-in**

Paste a Google **OAuth Web client ID** under **Settings → Google sign-in** to
add "Continue with Google" to sign-in and sign-up. It is a public identifier,
not a secret. One-time setup in Google Cloud Console:

1. <https://console.cloud.google.com> → create (or pick) a project.
2. APIs & Services → **OAuth consent screen** → External: app name, support
   email, developer contact. Publish the app when you are ready for real users.
3. Credentials → **Create credentials → OAuth client ID → Web application**.
4. **Authorized JavaScript origins** — add `https://matchup-mu.vercel.app` and
   (for local work) `http://localhost:5173`. No redirect URI is needed: the app
   uses Google Identity Services' ID-token flow.
5. Copy the client ID into the field and save. Leave it empty to turn the
   button off everywhere.

The browser gets a signed ID token from Google; the server verifies it against
the same client ID, checks that the email is verified, then creates or links
the account. A brand-new Google account still chooses a username, age, gender,
country and preferences — Google supplies identity, not the matching profile.

**M-PESA (Daraja)**

| Setting | Example | What it does |
| --- | --- | --- |
| **Consumer key / secret** | from the Daraja portal | Fetch the OAuth token. Masked on read; saving without retyping keeps the stored value |
| **Shortcode** | your Paybill number, or the **store / head-office** number used at Go Live for a till | The `BusinessShortCode` every push bills against — and what signs the password |
| **Shortcode type** | `Paybill` or `Buy Goods till` | Picks `CustomerPayBillOnline` vs `CustomerBuyGoodsOnline`. Must match the shortcode you entered, or Safaricom rejects every prompt |
| **Till number (PartyB)** | the till that receives the money — till type only | Empty means "same as the shortcode", which is right for many individual tills. Fill it only when Go Live used a different store number |
| **Passkey** | the Lipa na M-PESA Online passkey | Signs the request. This is *not* your account password |
| **Base URL** | `https://api.safaricom.co.ke` | `https://sandbox.safaricom.co.ke` while testing |
| **Callback URL** | `https://<your-host>/api/payments/notify` | Must be public **https** — Safaricom refuses plain http, cannot reach localhost, and silently rejects any URL containing `mpesa`, `safaricom`, `query`, `sql` or `exec` |
| **Instant creator payouts** | on/off | Sends withdrawals through B2C as soon as they are requested. Needs the B2C fields below |
| **B2C shortcode** | the B2C organisation shortcode | PartyA for the payout. Empty reuses the STK shortcode |
| **Initiator name** | API operator with ORG B2C API Initiator | Authenticates the B2C request |
| **Security credential** | encrypted initiator password, base64 | B2C's credential — **not** the STK passkey. Masked on read |
| **Payout result / timeout URL** | empty → derived from the callback origin | Safaricom's result and queue-timeout notifications |

**Callback URL is the field people get wrong.** Safaricom has to be able to
reach it from the public internet, and it refuses any URL containing `mpesa`,
`safaricom`, `query`, `sql` or `exec` in any casing — which is why the path is
`/api/payments/notify`, not `/api/mpesa/callback`. If your app is behind a
tunnel, put the tunnel's https URL there. Without a reachable callback,
verification falls back to polling, which works but is slower.

---

## 5. Testing before you announce it

`/admin` → Settings → **M-PESA** has a **Test connection** button. It reports
one line per requirement — credentials, shortcode, passkey, callback,
whether Safaricom issued a token — so you can tell "my key is wrong" apart
from "my shortcode is missing" without reading a stack trace.

Give it a phone number and it fires a **real KES 1 STK prompt** at that
number. That is the only honest end-to-end proof: Safaricom validates the
shortcode and passkey when it builds the prompt, so nothing upstream of it
can lie to you. A real KES 1 is actually charged, which is a cheap price for
knowing it works.

Then run the full loop:

1. Set a small price in Settings (e.g. `50`).
2. Press **Pay with M-PESA** in the lobby from your own phone.
3. Enter your PIN. The panel must flip to *Premium active* within a few
   seconds, without you touching the dashboard.
4. Check `/admin` → **Earnings** — the charge is there, marked paid, with its
   M-PESA receipt.
5. Set the real price afterwards.

---

## 6. Fees, taxes and compliance

- **Transaction fees** apply per collection; check the current tariff with
  Safaricom, they revise it.
- Money collected through your shortcode is your revenue. Keep the M-PESA
  statements — they are what you file against your KRA obligations.
- Getting that money onto your own number is a Safaricom configuration —
  settlement for a paybill, a withdrawal for a till. It does not change
  anything in this app.

---

## 7. If something goes wrong

| Symptom | Cause | Fix |
| --- | --- | --- |
| *"M-PESA cannot take a payment yet — the shortcode is still missing"* | No `BusinessShortCode` configured | Add your Paybill or till number in Settings. STK push cannot run without one |
| *"M-PESA rejected the credentials"* | Consumer key/secret wrong or expired | Re-copy them from the Daraja portal, save, then **Test connection** |
| The prompt never arrives on the phone | Wrong shortcode or passkey — Safaricom refuses the request silently on the buyer's side | **Test connection** with your own number; it reports the exact refusal |
| Same, and the refusal names the transaction type | **Shortcode type** does not match the shortcode (paybill set against a till, or the reverse) | Set *Settings → M-PESA → Shortcode type* to the rail your number actually is |
| The prompt arrives, they pay, but the panel stays pending | The callback URL is not reachable from the public internet | Fix the URL in Settings (https, public host). The poll will still settle it — just slower |
| *"That payment does not exist"* when polling | The charge expired — STK requests die after 5 minutes | Press pay again |
| Wrong premium length | — | The charge stores its own `premiumDays`. Adjust the user from `/admin` → Users if a past charge was mispriced |
| Panel says M-PESA is not accepting payments | The premium switch, or Daraja readiness, is off | Switch premium on in Settings and complete the M-PESA block |

A charge whose callback never arrived can still be settled by hand from
`/admin` → **Earnings**. `settle()` is idempotent, so clicking it cannot
double-grant premium even if the callback shows up a second later.
