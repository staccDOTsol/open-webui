/* openzoo wallet — connect a real Solana wallet and prepay credit.
 *
 * WHY THIS FILE. open-webui ships an empty /static/loader.js that app.html
 * already loads; it is the sanctioned place for custom front-end code, so a
 * fork does not have to rebuild the whole SvelteKit app to add a button.
 *
 * WHAT IT REPLACES. Without it, every user of an open-webui instance spends
 * from ONE burner wallet (~/.openzoo/wallet.json, owned by `npx openzoo`).
 * Anything that can reach the port can spend real money and there is no
 * per-user accounting. Here each person funds their own balance from their
 * own wallet.
 *
 * WHY PREPAY RATHER THAN PAY-PER-MESSAGE. A wallet popup per chat message is
 * unusable. The gateway already sells credit at FACE VALUE (it divides the
 * markup back out, so prepaying is never worse than paying per call), so one
 * signature buys many messages.
 *
 * THE FLOW — every leg verified against the live gateway:
 *   1. connect            wallet-standard, or a legacy window.* provider
 *   2. signMessage        `openzoo-namespace:<ns>:<ts>`  -> this IS the account.
 *                         The gateway keys credit by sha256(chain:signer:ns),
 *                         so a signature, not a login, identifies the tenant.
 *   3. POST /v1/credits/topup {usd}  -> 402 with accepts[]
 *   4. POST /v1/pay/build {accept, payer} -> UNSIGNED tx + envelope
 *   5. wallet.signTransaction        -> the only place a key is used
 *   6. re-POST /v1/credits/topup with x-payment -> 200 { creditedUsd, tx }
 *
 * WHY STEP 4 IS SERVER-SIDE. The browser cannot build this transaction
 * itself: the facilitator's /supported (wrap-pool facts) sends no CORS
 * headers, and the public Solana RPC 403s browser origins. The gateway does
 * have CORS and already exposes /v1/pay/build for exactly this - its own
 * error text says "EVM rows are EIP-3009 signatures, not transactions - sign
 * those client-side". So: server assembles, browser signs. No key leaves the
 * wallet, and we add no infrastructure.
 *
 * NEVER SHOW THE WRAPPED ASSET. Solana rows settle in a NAV-wrapped
 * Token-2022 twin, but users hold and think in plain USDC. The wrap is
 * plumbing. Every string in this file says USDC.
 */
(function () {
  'use strict';

  var GATEWAY = localStorage.getItem('openzoo:gateway') || 'https://x402-tokens.fly.dev';
  // ONE NAMESPACE ACROSS EVERY STACC APP. The gateway keys a tenant on
  // sha256(chain:signer:namespace), so this string decides whether your
  // wallet reaches the SAME leCore memory and the SAME credit balance here as
  // it does in `npx openzoo` and openzoo brain. It previously read
  // 'open-webui', which silently gave every user a fourth, app-local tenant —
  // and being localStorage-backed it could also drift per DEVICE, which is
  // the one thing that would break an otherwise stateless identity.
  //
  // Constant, not per-user: the signature proves ownership, so the namespace
  // does not need to be secret. A shared constant also leaks less than a
  // per-user hash, which is a stable tracking identifier.
  var NAMESPACE = 'stacc';
  var ESM_WEB3 = 'https://esm.sh/@solana/web3.js@1.98.0';
  var ESM_BS58 = 'https://esm.sh/bs58@6.0.0';

  // The gateway expires a namespace signature after 5 minutes. We therefore
  // sign at the moment of use rather than caching a signature - a stale one
  // fails with "namespace signature expired", which reads like a wallet bug.
  var SIG_TTL_MS = 4 * 60 * 1000;

  var state = { wallet: null, address: null, session: null, balance: null, busy: false,
                quote: null, usd: 5 };

  // The Solana rails settle in NAV-wrapped Token-2022 twins, but a user holds
  // and thinks in the underlying asset. The wrap is plumbing; these names are
  // the ONLY ones that may ever reach the screen. Never print yUSDCx/wTOKENx.
  var DISPLAY = {
    yUSDCx: 'USDC', wTOKENx: 'TOKEN', wLEOSx: 'LEOS',
    USDC: 'USDC', wUSDGx: 'USDG'
  };
  function assetName(sym) { return DISPLAY[sym] || sym; }
  function assetAmount(row) {
    var d = (row.extra && row.extra.decimals) || 0;
    var n = Number(row.maxAmountRequired) / Math.pow(10, d);
    // TOKEN/LEOS amounts are large and USDC amounts are cents — one format
    // cannot serve both without either lying or looking broken.
    return n >= 1000 ? n.toLocaleString(undefined, { maximumFractionDigits: 0 })
         : n >= 1    ? n.toFixed(2)
                     : n.toPrecision(3);
  }

  // ---------------------------------------------------------------- wallets

  // Two discovery paths on purpose. wallet-standard is how Jupiter, Backpack
  // and current Phantom/Solflare register; the legacy window.* globals are
  // still what older builds and some in-app browsers expose. Checking only
  // one of them silently omits real wallets.
  function discover() {
    var found = [];
    try {
      var reg = window.navigator && window.navigator.wallets;
      var std = (reg && typeof reg.get === 'function') ? reg.get() : [];
      (std || []).forEach(function (w) {
        var chains = w.chains || [];
        var solana = chains.some(function (c) { return String(c).indexOf('solana:') === 0; });
        if (solana && w.features && w.features['solana:signTransaction']) {
          found.push({ name: w.name, icon: w.icon, kind: 'standard', handle: w });
        }
      });
    } catch (e) { /* registry absent - fall through to legacy */ }

    [['Phantom', window.phantom && window.phantom.solana],
     ['Solflare', window.solflare],
     ['Backpack', window.backpack],
     ['Solana', window.solana]].forEach(function (pair) {
      var p = pair[1];
      if (!p || !p.signTransaction) return;
      if (found.some(function (f) { return f.name === pair[0]; })) return;
      found.push({ name: pair[0], icon: p.icon || null, kind: 'legacy', handle: p });
    });
    return found;
  }

  async function connect(entry) {
    if (entry.kind === 'legacy') {
      var res = await entry.handle.connect();
      var pk = (res && res.publicKey) || entry.handle.publicKey;
      return {
        name: entry.name,
        address: pk.toString(),
        signMessage: function (bytes) {
          return entry.handle.signMessage(bytes, 'utf8').then(function (r) {
            return r.signature || r;
          });
        },
        signTransaction: function (tx) { return entry.handle.signTransaction(tx); }
      };
    }
    var w = entry.handle;
    var acct = (w.accounts && w.accounts[0]) ||
      (await w.features['standard:connect'].connect()).accounts[0];
    return {
      name: entry.name,
      address: acct.address,
      signMessage: async function (bytes) {
        var f = w.features['solana:signMessage'];
        var out = await f.signMessage({ account: acct, message: bytes });
        return out[0].signature;
      },
      signTransaction: async function (tx) {
        var f = w.features['solana:signTransaction'];
        var out = await f.signTransaction({
          account: acct,
          transaction: tx.serialize({ requireAllSignatures: false, verifySignatures: false }),
          chain: 'solana:mainnet'
        });
        return out[0].signedTransaction;
      }
    };
  }

  // ------------------------------------------------------------ namespace

  async function sign() {
    if (state.session && Date.now() - state.session.at < SIG_TTL_MS) return state.session.headers;
    var bs58 = (await import(ESM_BS58)).default;
    var ts = String(Date.now());
    var msg = 'openzoo-namespace:' + NAMESPACE + ':' + ts;
    var sig = await state.wallet.signMessage(new TextEncoder().encode(msg));
    var headers = {
      'x-openzoo-namespace': NAMESPACE,
      'x-openzoo-namespace-sig': bs58.encode(sig instanceof Uint8Array ? sig : new Uint8Array(sig)),
      'x-openzoo-namespace-signer': state.wallet.address,
      'x-openzoo-namespace-ts': ts,
      'x-openzoo-namespace-chain': 'solana'
    };
    state.session = { at: Date.now(), headers: headers };
    return headers;
  }

  // ------------------------------------------------------------- payment

  function b64ToBytes(b64) {
    var bin = atob(b64), out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function bytesToB64(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }

  // Step one of two: ask what this costs, in every asset on offer. Split from
  // the payment so the user CHOOSES what to spend — the gateway quotes USDC,
  // TOKEN and LEOS on Solana (plus EVM rows on Base/Robinhood), and silently
  // taking accepts[0] would always spend their USDC.
  async function quoteTopUp(usd) {
    var headers = await sign();
    var jsonHeaders = Object.assign({ 'content-type': 'application/json' }, headers);
    var r = await fetch(GATEWAY + '/v1/credits/topup', {
      method: 'POST', headers: jsonHeaders, body: JSON.stringify({ usd: usd })
    });
    if (r.status === 200) return { covered: await r.json() };
    var challenge = await r.json();
    if (r.status !== 402) {
      throw new Error(challenge.detail || challenge.error || ('gateway ' + r.status));
    }
    var rows = (challenge.accepts || []).filter(function (a) {
      // Solana only for now: EVM rows are EIP-3009 signatures rather than
      // transactions and need a different signing path entirely.
      return String(a.network || '').indexOf('solana:') === 0;
    });
    if (!rows.length) throw new Error('no Solana payment row offered');
    return { rows: rows, usd: usd, headers: jsonHeaders };
  }

  async function payWith(accept, jsonHeaders, usd) {
    // Leg 2: the gateway assembles the transaction (wrap + transfer) because
    // the browser cannot reach the facilitator or an RPC.
    var built = await fetch(GATEWAY + '/v1/pay/build', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accept: accept, payer: state.wallet.address })
    }).then(function (x) { return x.json(); });
    if (!built.transaction) throw new Error(built.detail || built.error || 'could not build payment');

    // Leg 3: the wallet signs. The fee-payer slot is deliberately left empty
    // for the facilitator to fill, so this must NOT require all signatures.
    var web3 = await import(ESM_WEB3);
    var tx = web3.Transaction.from(b64ToBytes(built.transaction));
    var signed = await state.wallet.signTransaction(tx);
    var raw = (signed instanceof Uint8Array)
      ? signed
      : signed.serialize({ requireAllSignatures: false, verifySignatures: false });

    var envelope = built.envelope;
    envelope.payload.transaction = bytesToB64(raw);

    // Leg 4: same request, now with the payment. Credit is granted only after
    // the gateway settles this on-chain.
    var paid = await fetch(GATEWAY + '/v1/credits/topup', {
      method: 'POST',
      headers: Object.assign({ 'x-payment': btoa(JSON.stringify(envelope)) }, jsonHeaders),
      body: JSON.stringify({ usd: usd })
    });
    var out = await paid.json();
    if (!paid.ok) throw new Error(out.detail || out.error || ('payment rejected (' + paid.status + ')'));
    return out;
  }

  async function refreshBalance() {
    try {
      var headers = await sign();
      var r = await fetch(GATEWAY + '/v1/credits', { headers: headers });
      if (r.status === 401) {
        // The gateway now REFUSES an expired signature on money paths rather
        // than silently billing the shared tenant. Re-sign and say so.
        state.session = null;
        throw new Error('signature expired — reconnect to re-sign');
      }
      var d = await r.json();
      state.balance = (typeof d.balanceUsd === 'number') ? d.balanceUsd : null;
    } catch (e) { state.balance = null; msg.err = 'balance: ' + (e.message || e); }
    render();
  }

  // ------------------------------------------------------------------ ui

  var root, panel;

  function css() {
    var s = document.createElement('style');
    s.setAttribute('data-component', 'openzoo-wallet-style');
    // Themed off CSS CUSTOM PROPERTIES rather than fixed hexes, so the panel
    // follows open-webui's own light / dark / oled-dark / "her" themes instead
    // of being a dark rectangle stapled onto a light page. The defaults below
    // are the dark values; the html.light block overrides them.
    s.textContent = [
      ':root{--oz-bg:#141414;--oz-fg:#e6e6e6;--oz-dim:#8a8a8a;--oz-line:#333;',
      '      --oz-input:#0d0d0d;--oz-btn:#1c1c1c;--oz-accent:#c9f24d;--oz-accent-fg:#111;',
      '      --oz-shadow:rgba(0,0,0,.5)}',
      'html.light{--oz-bg:#fff;--oz-fg:#1a1a1a;--oz-dim:#6b6b6b;--oz-line:#e2e2e2;',
      '           --oz-input:#f7f7f7;--oz-btn:#f2f2f2;--oz-shadow:rgba(0,0,0,.14)}',
      'html.oled-dark{--oz-bg:#000;--oz-input:#080808;--oz-btn:#111;--oz-line:#262626}',
      'html.her{--oz-accent:#983724;--oz-accent-fg:#fff}',
      '#oz-wallet{position:fixed;right:16px;bottom:16px;z-index:9999;font:13px/1.4 ui-sans-serif,system-ui,sans-serif}',
      '#oz-wallet button{cursor:pointer;border-radius:8px;border:1px solid var(--oz-line);background:var(--oz-btn);color:var(--oz-fg);padding:8px 12px;font:inherit}',
      '#oz-wallet button:hover{border-color:var(--oz-dim)}',
      '#oz-wallet button[disabled]{opacity:.5;cursor:not-allowed}',
      '#oz-wallet .oz-primary{background:var(--oz-accent);color:var(--oz-accent-fg);border-color:var(--oz-accent);font-weight:600}',
      '#oz-panel{margin-top:8px;width:288px;background:var(--oz-bg);border:1px solid var(--oz-line);border-radius:12px;padding:14px;color:var(--oz-fg);box-shadow:0 8px 32px var(--oz-shadow)}',
      '#oz-panel h4{margin:0 0 10px;font-size:13px;color:var(--oz-fg)}',
      '#oz-panel .oz-row{display:flex;gap:6px;align-items:center;margin-top:8px}',
      '#oz-panel input{flex:1;min-width:0;background:var(--oz-input);border:1px solid var(--oz-line);border-radius:8px;color:var(--oz-fg);padding:8px;font:inherit}',
      '#oz-panel .oz-muted{color:var(--oz-dim);font-size:11px;margin-top:8px;word-break:break-all}',
      '#oz-panel .oz-err{color:#e5484d;font-size:11px;margin-top:8px}',
      '#oz-panel .oz-ok{color:#30a46c;font-size:11px;margin-top:8px;word-break:break-all}',
      '#oz-panel .oz-bal{font-size:22px;font-weight:600;color:var(--oz-fg);margin:2px 0 0}',
      '#oz-panel .oz-asset{display:flex;justify-content:space-between;gap:8px;width:100%;margin-top:6px;text-align:left}',
      '#oz-panel .oz-asset span:last-child{color:var(--oz-dim);font-variant-numeric:tabular-nums}'
    ].join('');
    document.head.appendChild(s);
  }

  function short(a) { return a ? a.slice(0, 4) + '…' + a.slice(-4) : ''; }
  var msg = { err: '', ok: '' };

  function render() {
    if (!root) return;
    var connected = !!state.wallet;
    root.innerHTML = '';

    var toggle = document.createElement('button');
    toggle.setAttribute('data-component', 'openzoo-wallet-toggle');
    toggle.className = connected ? '' : 'oz-primary';
    toggle.textContent = connected
      ? ('◎ ' + short(state.address) + (state.balance != null ? '  $' + state.balance.toFixed(2) : ''))
      : 'Connect Wallet';
    toggle.onclick = function () { panel.style.display = panel.style.display === 'none' ? 'block' : 'none'; };
    root.appendChild(toggle);
    root.appendChild(panel);

    panel.innerHTML = '';
    var h = document.createElement('h4');
    h.setAttribute('data-component', 'openzoo-wallet-title');
    h.textContent = connected ? 'openzoo credit' : 'Connect a Solana wallet';
    panel.appendChild(h);

    if (!connected) {
      var wallets = discover();
      if (!wallets.length) {
        var none = document.createElement('div');
        none.setAttribute('data-component', 'openzoo-no-wallet');
        none.className = 'oz-muted';
        none.textContent = 'No Solana wallet detected. Install Phantom, Solflare, Backpack or Jupiter and reload.';
        panel.appendChild(none);
      }
      wallets.forEach(function (w) {
        var b = document.createElement('button');
        b.setAttribute('data-component', 'openzoo-connect-' + w.name.toLowerCase());
        b.style.width = '100%'; b.style.marginTop = '6px'; b.style.textAlign = 'left';
        b.textContent = w.name;
        b.onclick = async function () {
          msg = { err: '', ok: '' };
          try {
            state.wallet = await connect(w);
            state.address = state.wallet.address;
            render();
            refreshBalance();
          } catch (e) { msg.err = e.message || String(e); render(); }
        };
        panel.appendChild(b);
      });
    } else {
      var bal = document.createElement('p');
      bal.setAttribute('data-component', 'openzoo-balance');
      bal.className = 'oz-bal';
      bal.textContent = state.balance == null ? '—' : '$' + state.balance.toFixed(2);
      panel.appendChild(bal);

      var lbl = document.createElement('div');
      lbl.setAttribute('data-component', 'openzoo-balance-label');
      lbl.className = 'oz-muted';
      lbl.textContent = 'prepaid credit · sold at face value, no markup on top-up';
      panel.appendChild(lbl);

      var row = document.createElement('div');
      row.setAttribute('data-component', 'openzoo-topup-row');
      row.className = 'oz-row';
      var amt = document.createElement('input');
      amt.setAttribute('data-component', 'openzoo-topup-amount');
      amt.type = 'number'; amt.min = '1'; amt.max = '500'; amt.value = '5';
      var go = document.createElement('button');
      go.setAttribute('data-component', 'openzoo-topup-submit');
      go.className = 'oz-primary';
      go.textContent = state.busy ? '…' : 'Top up';
      go.disabled = state.busy;
      go.onclick = async function () {
        msg = { err: '', ok: '' };
        var usd = Number(amt.value);
        // The gateway enforces this too, but failing here costs no popup.
        if (!(usd >= 1 && usd <= 500)) { msg.err = 'amount must be $1–$500'; return render(); }
        state.busy = true; render();
        try {
          var q = await quoteTopUp(usd);
          if (q.covered) { state.balance = q.covered.balanceUsd; msg.ok = 'already covered'; }
          else { state.quote = q; }          // -> renders the asset picker
        } catch (e) { msg.err = e.message || String(e); }
        state.busy = false; render();
      };
      row.appendChild(amt); row.appendChild(go);
      panel.appendChild(row);

      // Asset picker. Shown only after a quote, because the amounts are real
      // quoted numbers rather than a guess at an exchange rate.
      if (state.quote) {
        var pick = document.createElement('div');
        pick.setAttribute('data-component', 'openzoo-asset-picker');
        pick.className = 'oz-muted';
        pick.textContent = 'pay $' + state.quote.usd + ' with:';
        panel.appendChild(pick);

        state.quote.rows.forEach(function (row2) {
          var sym = (row2.extra && row2.extra.symbol) || '';
          var b = document.createElement('button');
          b.setAttribute('data-component', 'openzoo-pay-' + assetName(sym).toLowerCase());
          b.className = 'oz-asset';
          b.disabled = state.busy;
          var l = document.createElement('span'); l.textContent = assetName(sym);
          var rgt = document.createElement('span'); rgt.textContent = assetAmount(row2);
          b.appendChild(l); b.appendChild(rgt);
          b.onclick = async function () {
            msg = { err: '', ok: '' };
            state.busy = true; render();
            try {
              var out = await payWith(row2, state.quote.headers, state.quote.usd);
              msg.ok = 'credited $' + out.creditedUsd + (out.tx ? ' · ' + out.tx.slice(0, 16) + '…' : '');
              state.balance = out.balanceUsd;
              state.quote = null;
            } catch (e) { msg.err = e.message || String(e); }
            state.busy = false; render();
          };
          panel.appendChild(b);
        });

        var cancel = document.createElement('button');
        cancel.setAttribute('data-component', 'openzoo-pay-cancel');
        cancel.style.width = '100%'; cancel.style.marginTop = '6px';
        cancel.textContent = 'Cancel';
        cancel.onclick = function () { state.quote = null; msg = { err: '', ok: '' }; render(); };
        panel.appendChild(cancel);
      }

      var addr = document.createElement('div');
      addr.setAttribute('data-component', 'openzoo-address');
      addr.className = 'oz-muted';
      addr.textContent = state.wallet.name + ' · ' + state.address;
      panel.appendChild(addr);

      var dc = document.createElement('button');
      dc.setAttribute('data-component', 'openzoo-disconnect');
      dc.style.width = '100%'; dc.style.marginTop = '8px';
      dc.textContent = 'Disconnect';
      dc.onclick = function () {
        // Clear the SESSION too, not just the adapter - otherwise the next
        // call would still carry the previous tenant's headers.
        state = { wallet: null, address: null, session: null, balance: null, busy: false };
        msg = { err: '', ok: '' };
        render();
      };
      panel.appendChild(dc);
    }

    if (msg.err) {
      var e1 = document.createElement('div');
      e1.setAttribute('data-component', 'openzoo-error');
      e1.className = 'oz-err'; e1.textContent = msg.err;
      panel.appendChild(e1);
    }
    if (msg.ok) {
      var o1 = document.createElement('div');
      o1.setAttribute('data-component', 'openzoo-success');
      o1.className = 'oz-ok'; o1.textContent = msg.ok;
      panel.appendChild(o1);
    }
  }

  function mount() {
    if (document.getElementById('oz-wallet')) return;
    css();
    root = document.createElement('div');
    root.id = 'oz-wallet';
    root.setAttribute('data-component', 'openzoo-wallet');
    panel = document.createElement('div');
    panel.id = 'oz-panel';
    panel.setAttribute('data-component', 'openzoo-wallet-panel');
    panel.style.display = 'none';
    document.body.appendChild(root);
    render();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount);
  } else {
    mount();
  }
  // Wallets that register late (wallet-standard fires after page load) would
  // otherwise never appear in a panel rendered at DOMContentLoaded.
  window.addEventListener('wallet-standard:register-wallet', function () {
    if (!state.wallet) render();
  });
})();
