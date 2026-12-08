/* 유가족 대리 위임 계약 — 유족 서명 화면 (로그인 없음: 문자로 받은 주소 + 휴대전화 인증번호)
   흐름: 주소 확인 → 인증번호 받기 → 확인(30분 세션) → 계약서 읽기 → 동의·내 정보·서명 → 제출 → 완료본 내려받기
   순수 JS (TypeScript 문법 금지) */
(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };
  var TOKEN = "";
  var SESSION = "";
  var VIEW = null;
  var SIGN_MODE = "draw";
  var otpTimer = null;
  var resendTimer = null;

  /* ── 주소의 토큰은 세션 저장소로 옮기고 주소창에서는 지운다(화면 캡처·공유 때 노출 방지) ── */
  try {
    var qs = new URLSearchParams(location.search);
    var t = qs.get("t");
    if (t) {
      sessionStorage.setItem("mandate_t", t);
      sessionStorage.removeItem("mandate_s");
      history.replaceState(null, "", location.pathname);
    }
    TOKEN = t || sessionStorage.getItem("mandate_t") || "";
    SESSION = sessionStorage.getItem("mandate_s") || "";
  } catch (e) {
    TOKEN = new URLSearchParams(location.search).get("t") || "";
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function show(id) { $(id).classList.remove("hidden"); }
  function hide(id) { $(id).classList.add("hidden"); }
  function msg(id, text, kind) {
    var el = $(id);
    if (!text) { el.className = "msg"; el.textContent = ""; return; }
    el.className = "msg show " + (kind || "info");
    el.textContent = text;
  }
  function fmtDT(d) {
    if (!d) return "";
    try {
      var t = new Date(d);
      return t.toLocaleString("ko-KR", { timeZone: "Asia/Seoul", year: "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit" });
    } catch (e) { return String(d); }
  }

  function post(body) {
    body.t = TOKEN;
    if (SESSION) body.s = SESSION;
    return fetch("/api/mandate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).then(function (r) {
      return r.json().catch(function () { return { ok: false, error: "응답을 읽지 못했습니다 (HTTP " + r.status + ")" }; })
        .then(function (j) { j._status = r.status; return j; });
    });
  }
  function dataOf(j) { return (j && j.data && j.data.data) || (j && j.data) || j || {}; }

  function fail(text) {
    hide("stLoading"); hide("stVerify"); hide("stMain");
    $("errText").textContent = text || "주소가 올바르지 않습니다.";
    show("stError");
  }

  function setContact(staff) {
    if (!staff || (!staff.name && !staff.phone)) return;
    var tel = String(staff.phone || "").replace(/[^0-9]/g, "");
    $("contact").innerHTML = "궁금한 점: " + esc(staff.name || "담당자") +
      (tel ? ' · <a href="tel:' + esc(tel) + '">' + esc(staff.phone) + "</a>" : "");
  }

  /* ── 1. 첫 화면 ── */
  function start() {
    if (!TOKEN) { fail("문자로 받은 주소를 그대로 열어 주세요."); return; }
    fetch("/api/mandate?t=" + encodeURIComponent(TOKEN), { headers: { "Accept": "application/json" } })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (!j || !j.ok) { fail((j && j.error) || "주소를 확인하지 못했습니다."); return; }
        var d = dataOf(j);
        setContact(d.staff);
        $("vName").textContent = d.name || "";
        $("vPhone").textContent = d.maskedPhone || "";
        hide("stLoading");
        if (SESSION) { loadView(true); return; }
        show("stVerify");
      })
      .catch(function () { fail("인터넷 연결을 확인한 뒤 다시 열어 주세요."); });
  }

  /* ── 2. 인증번호 ── */
  function startOtpTimer(sec) {
    clearInterval(otpTimer);
    var left = sec;
    var tick = function () {
      var m = Math.floor(left / 60), s = left % 60;
      $("otpTimer").textContent = left > 0 ? "(" + m + ":" + (s < 10 ? "0" : "") + s + " 남음)" : "(시간이 지났습니다. 다시 받아 주세요)";
      if (left <= 0) clearInterval(otpTimer);
      left--;
    };
    tick();
    otpTimer = setInterval(tick, 1000);
  }
  function lockResend(sec) {
    var b = $("btnResend");
    b.disabled = true;
    clearInterval(resendTimer);
    var left = sec;
    b.textContent = "다시 받기 (" + left + ")";
    resendTimer = setInterval(function () {
      left--;
      if (left <= 0) { clearInterval(resendTimer); b.disabled = false; b.textContent = "다시 받기"; return; }
      b.textContent = "다시 받기 (" + left + ")";
    }, 1000);
  }
  function requestOtp() {
    var b1 = $("btnOtp");
    b1.disabled = true;
    msg("vMsg", "");
    post({ action: "otp" }).then(function (j) {
      b1.disabled = false;
      if (!j.ok) {
        msg("vMsg", j.error || "인증번호를 보내지 못했습니다.", "err");
        if (j.retryAfter) lockResend(j.retryAfter);
        return;
      }
      var d = dataOf(j);
      hide("btnOtp");
      show("otpArea");
      msg("vMsg", j.message || "인증번호를 보냈습니다.", "ok");
      startOtpTimer(d.expiresIn || 300);
      lockResend(60);
      $("otpCode").value = "";
      $("otpCode").focus();
    }).catch(function () { b1.disabled = false; msg("vMsg", "인터넷 연결을 확인해 주세요.", "err"); });
  }
  function verifyOtp() {
    var code = String($("otpCode").value || "").replace(/[^0-9]/g, "");
    if (code.length !== 6) { msg("vMsg", "인증번호 6자리를 입력해 주세요.", "err"); return; }
    var b = $("btnVerify");
    b.disabled = true;
    post({ action: "verify", code: code }).then(function (j) {
      b.disabled = false;
      if (!j.ok) { msg("vMsg", j.error || "인증번호를 확인하지 못했습니다.", "err"); return; }
      var d = dataOf(j);
      SESSION = d.session || "";
      try { sessionStorage.setItem("mandate_s", SESSION); } catch (e) { /* 무시 */ }
      clearInterval(otpTimer); clearInterval(resendTimer);
      hide("stVerify");
      loadView(false);
    }).catch(function () { b.disabled = false; msg("vMsg", "인터넷 연결을 확인해 주세요.", "err"); });
  }

  function backToVerify(text) {
    SESSION = "";
    try { sessionStorage.removeItem("mandate_s"); } catch (e) { /* 무시 */ }
    hide("stMain");
    show("stVerify");
    show("btnOtp");
    hide("otpArea");
    msg("vMsg", text || "본인 확인 시간이 지났습니다. 인증번호를 다시 받아 주세요.", "info");
  }

  /* ── 3. 계약서 보기 ── */
  function renderDoc(text) {
    var out = [];
    String(text || "").split("\n").forEach(function (raw) {
      var line = raw.replace(/\{\{[^}]+\}\}/g, "______").replace(/\s+$/, "");
      var t = line.trim();
      if (!t) return;
      if (/^제\s*\d+\s*조/.test(t)) out.push("<h3>" + esc(t) + "</h3>");
      else if (/^\[.+\]$/.test(t)) out.push("<h4>" + esc(t.slice(1, -1)) + "</h4>");
      else if (/^[①-⑳]/.test(t)) out.push('<p class="item">' + esc(t) + "</p>");
      else if (/^\d+\.\s/.test(t) || /^·/.test(t)) out.push('<p class="sub">' + esc(t) + "</p>");
      else out.push("<p>" + esc(t) + "</p>");
    });
    return out.join("");
  }

  function renderConsents(d) {
    $("consentIntro").textContent = d.consentIntro || "";
    $("consentFooter").textContent = d.consentFooter || "";
    var prev = (d.me && d.me.consents) || {};
    $("consentList").innerHTML = (d.consents || []).map(function (c) {
      var name = "cs_" + c.key;
      var yes = prev[c.key] === true;      /* 미리 체크하지 않는다 — 유족이 직접 고른다 */
      var no = prev[c.key] === false;
      return '<div class="consent">' +
        '<div class="ct">' + esc(c.no + ". " + c.title) + (c.required ? '<span class="req">필수</span>' : '<span class="opt">선택</span>') + "</div>" +
        "<dl><dt>항목</dt><dd>" + esc(c.items) + "</dd><dt>목적</dt><dd>" + esc(c.purpose) + "</dd>" +
        "<dt>받는 곳</dt><dd>" + esc(c.to) + "</dd><dt>보관 기간</dt><dd>" + esc(c.period) + "</dd></dl>" +
        '<div class="choice">' +
        '<label><input type="radio" name="' + name + '" value="yes"' + (yes ? " checked" : "") + "> 동의합니다</label>" +
        '<label><input type="radio" name="' + name + '" value="no"' + (no ? " checked" : "") + "> 동의하지 않습니다</label>" +
        "</div></div>";
    }).join("");
  }

  function renderStatus(d) {
    var me = d.me || {};
    var people = [{ name: me.name, roleLabel: me.roleLabel, signed: me.state === "signed", self: true }].concat(d.others || []);
    $("sPeople").innerHTML = people.map(function (p) {
      return "<li><span>" + esc(p.name) + ' <span class="muted">' + esc(p.roleLabel || "") + (p.self ? " · 나" : "") + "</span></span>" +
        '<span class="tag' + (p.signed ? " ok" : "") + '">' + (p.signed ? "서명 완료" : "서명 전") + "</span></li>";
    }).join("");
    if (d.canDownload) {
      $("sTitle").textContent = "계약이 맺어졌습니다";
      $("sText").textContent = "모든 유족의 서명이 " + fmtDT(d.completedAt) + "에 끝났습니다. 계약서와 위임장을 내려받아 보관해 주세요.";
      show("dlRow");
    } else if (me.state === "signed") {
      $("sTitle").textContent = "서명해 주셔서 감사합니다";
      $("sText").textContent = "다른 유족의 서명이 끝나면 계약서를 내려받을 수 있는 주소를 문자로 보내 드립니다.";
      hide("dlRow");
    } else {
      $("sTitle").textContent = (d.deceasedName ? "고(故) " + d.deceasedName + " 선생님 · " : "") + "위임 계약";
      $("sText").textContent = "아래 계약서를 읽고, 맨 아래에서 동의와 서명을 해 주세요.";
      hide("dlRow");
    }
  }

  function loadView(fromStored) {
    post({ action: "view" }).then(function (j) {
      if (!j.ok) {
        if (j.code === "session" || j._status === 401) { backToVerify(fromStored ? "본인 확인이 필요합니다. 인증번호를 받아 주세요." : j.error); return; }
        fail(j.error || "계약서를 불러오지 못했습니다.");
        return;
      }
      var d = dataOf(j);
      VIEW = d;
      setContact(d.staff);
      hide("stLoading"); hide("stVerify");
      renderStatus(d);
      $("docTitle").textContent = d.title || "유가족 대리 위임 계약서";
      $("docBody").innerHTML = renderDoc(d.body);
      $("poaBody").innerHTML = renderDoc(d.poa);
      var me = d.me || {};
      if (me.state === "signed" || d.status !== "sent") {
        hide("cardSign");
      } else {
        show("cardSign");
        renderConsents(d);
        $("inBirth").value = me.birthDate || "";
        $("inAddr").value = me.address || "";
        if (me.needsAddress) show("addrWrap"); else hide("addrWrap");
        setTimeout(setupCanvas, 30);
      }
      show("stMain");
    }).catch(function () { fail("인터넷 연결을 확인한 뒤 다시 열어 주세요."); });
  }

  /* ── 4. 서명 패드 ── */
  var canvas = null, ctx = null, drawing = false, dirty = false, last = null;
  function setupCanvas() {
    canvas = $("sig");
    if (!canvas) return;
    ctx = canvas.getContext("2d");
    var r = canvas.getBoundingClientRect();
    var dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(r.width * dpr));
    canvas.height = Math.max(1, Math.round(r.height * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.lineWidth = 2.6; ctx.lineCap = "round"; ctx.lineJoin = "round"; ctx.strokeStyle = "#111";
    dirty = false;
  }
  function pos(e) {
    var r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }
  function bindCanvas() {
    var c = $("sig");
    c.addEventListener("pointerdown", function (e) {
      if (!ctx) setupCanvas();
      drawing = true; last = pos(e);
      try { c.setPointerCapture(e.pointerId); } catch (x) { /* 무시 */ }
      e.preventDefault();
    });
    c.addEventListener("pointermove", function (e) {
      if (!drawing) return;
      var p = pos(e);
      ctx.beginPath(); ctx.moveTo(last.x, last.y); ctx.lineTo(p.x, p.y); ctx.stroke();
      last = p; dirty = true;
      e.preventDefault();
    });
    var up = function () { drawing = false; };
    c.addEventListener("pointerup", up);
    c.addEventListener("pointercancel", up);
    c.addEventListener("pointerleave", up);
    $("btnClear").addEventListener("click", function () { setupCanvas(); });
    window.addEventListener("resize", function () { if (!dirty) setupCanvas(); });
  }

  function setMode(mode) {
    SIGN_MODE = mode;
    Array.prototype.forEach.call(document.querySelectorAll(".tabs button"), function (b) {
      b.classList.toggle("on", b.getAttribute("data-mode") === mode);
    });
    if (mode === "draw") { show("modeDraw"); hide("modeType"); setTimeout(setupCanvas, 20); }
    else { hide("modeDraw"); show("modeType"); }
  }

  /* ── 5. 제출 ── */
  function submitSign() {
    if (!VIEW) return;
    msg("signMsg", "");
    var consents = {};
    var missing = null, unpicked = null;
    (VIEW.consents || []).forEach(function (c) {
      var sel = document.querySelector('input[name="cs_' + c.key + '"]:checked');
      if (!sel && !unpicked) unpicked = c;
      consents[c.key] = !!(sel && sel.value === "yes");
      if (c.required && !consents[c.key] && !missing) missing = c;
    });
    if (unpicked) { msg("signMsg", "개인정보 동의 " + unpicked.no + "번 항목의 동의 여부를 골라 주세요.", "err"); return; }
    if (missing) { msg("signMsg", "필수 동의 항목(" + missing.no + ". " + missing.title + ")에 동의해야 서명할 수 있습니다.", "err"); return; }
    var birth = String($("inBirth").value || "").trim();
    if (!birth) { msg("signMsg", "생년월일을 입력해 주세요.", "err"); $("inBirth").focus(); return; }
    var me = VIEW.me || {};
    var addr = String($("inAddr").value || "").trim();
    if (me.needsAddress && addr.length < 5) { msg("signMsg", "주소를 입력해 주세요.", "err"); $("inAddr").focus(); return; }
    var body = { action: "sign", agree: $("chkAgree").checked, birthDate: birth, address: addr, consents: consents, signatureType: SIGN_MODE };
    if (!body.agree) { msg("signMsg", "계약서 내용을 확인했다는 칸에 체크해 주세요.", "err"); return; }
    if (SIGN_MODE === "draw") {
      if (!dirty) { msg("signMsg", "서명란에 손가락이나 마우스로 서명해 주세요.", "err"); return; }
      body.signaturePng = canvas.toDataURL("image/png");
    } else {
      var n = String($("inTyped").value || "").trim();
      if (!n) { msg("signMsg", "이름을 입력해 주세요.", "err"); return; }
      body.signedName = n;
    }
    if (!window.confirm("이 내용으로 서명하고 제출할까요? 제출한 뒤에는 고칠 수 없습니다.")) return;
    var b = $("btnSign");
    b.disabled = true; b.textContent = "제출하는 중…";
    post(body).then(function (j) {
      b.disabled = false; b.textContent = "서명하고 제출하기";
      if (!j.ok) {
        if (j.code === "session" || j._status === 401) { backToVerify(j.error); return; }
        msg("signMsg", j.error || "서명을 제출하지 못했습니다.", "err");
        return;
      }
      window.scrollTo(0, 0);
      loadView(false);
      setTimeout(function () { alert(j.message || "서명이 끝났습니다."); }, 200);
    }).catch(function () {
      b.disabled = false; b.textContent = "서명하고 제출하기";
      msg("signMsg", "인터넷 연결을 확인한 뒤 다시 눌러 주세요.", "err");
    });
  }

  /* ── 6. 완료본 내려받기 ── */
  function download(kind) {
    var body = { action: "pdf", kind: kind, t: TOKEN, s: SESSION };
    fetch("/api/mandate", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
      .then(function (r) {
        var ct = r.headers.get("Content-Type") || "";
        if (ct.indexOf("application/pdf") === -1) {
          return r.json().then(function (j) {
            if (j.code === "session" || r.status === 401) { backToVerify(j.error); return; }
            alert(j.error || "내려받지 못했습니다.");
          });
        }
        var cd = r.headers.get("Content-Disposition") || "";
        var m = /filename\*=UTF-8''([^;]+)/.exec(cd);
        var fname = m ? decodeURIComponent(m[1]) : (kind === "poa" ? "위임장.pdf" : "위임계약서.pdf");
        return r.blob().then(function (blob) {
          var url = URL.createObjectURL(blob);
          var a = document.createElement("a");
          a.href = url; a.download = fname;
          document.body.appendChild(a); a.click();
          setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 1500);
        });
      })
      .catch(function () { alert("인터넷 연결을 확인해 주세요."); });
  }

  /* ── 연결 ── */
  document.addEventListener("DOMContentLoaded", function () {
    $("btnOtp").addEventListener("click", requestOtp);
    $("btnResend").addEventListener("click", requestOtp);
    $("btnVerify").addEventListener("click", verifyOtp);
    $("otpCode").addEventListener("keydown", function (e) { if (e.key === "Enter") verifyOtp(); });
    $("btnSign").addEventListener("click", submitSign);
    $("btnDlContract").addEventListener("click", function () { download("contract"); });
    $("btnDlPoa").addEventListener("click", function () { download("poa"); });
    Array.prototype.forEach.call(document.querySelectorAll(".tabs button"), function (b) {
      b.addEventListener("click", function () { setMode(b.getAttribute("data-mode")); });
    });
    bindCanvas();
    start();
  });
})();
